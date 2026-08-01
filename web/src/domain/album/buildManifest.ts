import exifr from 'exifr';
import { PhotoTag } from '@protontech/drive-sdk';
import type { Proton } from '@/domain/proton/client';
import { looksLikeHeic, looksLikeVideo } from '@/domain/media/isobmff';
import { haversineM } from '@/shared/lib/geo';
import { semaphore } from '@/shared/lib/semaphore';
import { reverseGeocode } from './geocode';
import type { Manifest, Photo, Stop } from './types';

const EXIF_HEAD_BYTES = 256 * 1024; // EXIF (incl. GPS) lives at the head of the file
const DOWNLOAD_CONCURRENCY = 4; // be a good citizen re: rate limits
const STOP_RADIUS_M = 500; // start a new stop only after moving this far from the running centroid
const DEFAULT_ASPECT_RATIO = 1.5; // 3:2 landscape, used when EXIF dimensions are missing

type Sdk = Proton['photos'];
type AlbumRef = { uid: string; name: string };
type AlbumItem = { nodeUid: string; captureTime: Date };

export async function buildManifest(
  sdk: Sdk,
  album: AlbumRef,
  locale: string, // stop places are geocoded in this language and cached in the manifest
  onProgress?: (done: number, total: number) => void,
): Promise<Manifest> {
  const items = await listAlbumChronologically(sdk, album.uid);
  const photos = await extractPhotoMetadata(sdk, items, onProgress);

  dropStaleGpsFixes(photos);
  inferMissingPositions(photos);

  const stops = clusterIntoStops(photos);
  await geocodeStopPlaces(stops, locale);

  return {
    title: album.name,
    albumUid: album.uid,
    coverNodeUid: photos[0]?.nodeUid ?? null,
    bounds: boundsAround(photos),
    route: routeThrough(stops),
    stops,
  };
}

async function listAlbumChronologically(sdk: Sdk, albumUid: string): Promise<AlbumItem[]> {
  const items: AlbumItem[] = [];
  for await (const item of sdk.iterateAlbum(albumUid)) items.push(item);
  items.sort((first, second) => +first.captureTime - +second.captureTime);
  return items;
}

async function extractPhotoMetadata(
  sdk: Sdk,
  items: AlbumItem[],
  onProgress?: (done: number, total: number) => void,
): Promise<Photo[]> {
  const photos: Photo[] = new Array(items.length);
  let done = 0;
  const slot = semaphore(DOWNLOAD_CONCURRENCY);
  await Promise.all(items.map((item, index) => slot.run(async () => {
    photos[index] = await readPhoto(sdk, item, String(index).padStart(4, '0'));
    onProgress?.(++done, items.length);
  })));
  return photos;
}

async function readPhoto(sdk: Sdk, item: AlbumItem, id: string): Promise<Photo> {
  const motionUid = await findMotionVideoUid(sdk, item.nodeUid);
  const head = await downloadFileHead(sdk, item.nodeUid);
  const exif = head ? await summarizeExif(head) : emptyExifSummary();
  return {
    id,
    nodeUid: item.nodeUid,
    takenAt: exif.takenAt ?? item.captureTime.toISOString(),
    lat: exif.lat,
    lng: exif.lng,
    approx: false,
    ar: exif.aspectRatio,
    isVideo: head ? looksLikeVideo(head) : false,
    isHeic: head ? looksLikeHeic(head) : false,
    motionUid,
  };
}

// Live Photo: the still's node lists a related motion-video node to play.
async function findMotionVideoUid(sdk: Sdk, nodeUid: string): Promise<string | undefined> {
  try {
    const node = await sdk.getNode(nodeUid);
    const tags: number[] = node?.photo?.tags ?? [];
    const related: string[] = node?.photo?.relatedPhotoNodeUids ?? [];
    const isLivePhoto = tags.includes(PhotoTag.LivePhotos) || tags.includes(PhotoTag.MotionPhotos);
    return isLivePhoto && related.length ? related[0] : undefined;
  } catch {
    return undefined;
  }
}

async function downloadFileHead(sdk: Sdk, nodeUid: string): Promise<Uint8Array | null> {
  const downloader = await sdk.getFileDownloader(nodeUid);
  const stream = downloader.getSeekableStream();
  try {
    const { value } = await stream.read(EXIF_HEAD_BYTES);
    return value;
  } catch {
    return null;
  } finally {
    // CRITICAL: release the download slot. The SDK caps concurrent downloads at 5; the
    // seekable stream holds a slot until cancelled, so without this it stalls after 5.
    try {
      await (stream as { reader?: { cancel(): Promise<unknown> } }).reader?.cancel();
    } catch { /* ignore */ }
  }
}

type ExifSummary = {
  lat: number | null;
  lng: number | null;
  takenAt: string | null;
  aspectRatio: number;
};

function emptyExifSummary(): ExifSummary {
  return { lat: null, lng: null, takenAt: null, aspectRatio: DEFAULT_ASPECT_RATIO };
}

async function summarizeExif(head: Uint8Array): Promise<ExifSummary> {
  const gps = await exifr.gps(head).catch(() => null);
  const meta = await exifr
    .parse(head, ['DateTimeOriginal', 'ExifImageWidth', 'ExifImageHeight', 'Orientation'])
    .catch(() => null);
  return {
    lat: gps?.latitude ?? null,
    lng: gps?.longitude ?? null,
    takenAt: meta?.DateTimeOriginal?.toISOString?.() ?? null,
    aspectRatio: aspectRatioFrom(meta),
  };
}

function aspectRatioFrom(meta: { ExifImageWidth?: number; ExifImageHeight?: number; Orientation?: number } | null): number {
  const width = meta?.ExifImageWidth;
  const height = meta?.ExifImageHeight;
  if (!width || !height) return DEFAULT_ASPECT_RATIO;
  const isRotated = [5, 6, 7, 8].includes(meta?.Orientation ?? 0);
  return isRotated ? height / width : width / height;
}

// A fix that reappears bit-identically AFTER the camera reported a different position is a
// cached/stale value written into EXIF (real GPS jitters by meters even on a tripod), not a
// revisit. Distrust every photo carrying such a value and let interpolation place them.
// Contiguous repeats are left alone: same-spot bursts are normal and harmless.
function dropStaleGpsFixes(photos: Photo[]): void {
  const coordinateOf = (photo: Photo) => `${photo.lat},${photo.lng}`;
  const geotagged = photos.filter((photo) => photo.lat != null);

  const runsPerCoordinate = new Map<string, number>();
  let previousCoordinate: string | null = null;
  for (const photo of geotagged) {
    const coordinate = coordinateOf(photo);
    if (coordinate !== previousCoordinate) {
      runsPerCoordinate.set(coordinate, (runsPerCoordinate.get(coordinate) ?? 0) + 1);
    }
    previousCoordinate = coordinate;
  }

  for (const photo of geotagged) {
    const reappears = runsPerCoordinate.get(coordinateOf(photo))! > 1;
    if (reappears) {
      photo.lat = null;
      photo.lng = null;
    }
  }
}

// Place ungeotagged photos between their nearest real fixes in ALBUM ORDER (the order the
// feed trusts), using time only for the fraction along the segment. takenAt mixes two clocks
// (EXIF vs SDK captureTime fallback), so bracketing by takenAt could pair a photo with fixes
// from a different stop and send the route backwards; index order cannot.
function inferMissingPositions(photos: Photo[]): void {
  if (!photos.some((photo) => photo.lat != null)) return;
  photos.forEach((photo, index) => {
    if (photo.lat != null) return;
    const before = nearestRealFix(photos, index, -1);
    const after = nearestRealFix(photos, index, +1);
    if (before && after) {
      const fraction = timeFractionBetween(photo, before, after);
      photo.lat = before.lat! + fraction * (after.lat! - before.lat!);
      photo.lng = before.lng! + fraction * (after.lng! - before.lng!);
    } else {
      const neighbour = (before ?? after)!;
      photo.lat = neighbour.lat;
      photo.lng = neighbour.lng;
    }
    photo.approx = true;
  });
}

function isRealFix(photo: Photo): boolean {
  return photo.lat != null && !photo.approx;
}

function nearestRealFix(photos: Photo[], start: number, step: -1 | 1): Photo | null {
  for (let index = start + step; index >= 0 && index < photos.length; index += step) {
    if (isRealFix(photos[index]!)) return photos[index]!;
  }
  return null;
}

function timeFractionBetween(photo: Photo, before: Photo, after: Photo): number {
  const takenAtMs = (target: Photo) => (target.takenAt ? Date.parse(target.takenAt) : NaN);
  const fraction = (takenAtMs(photo) - takenAtMs(before)) / (takenAtMs(after) - takenAtMs(before));
  return Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0.5;
}

// Consecutive photos form one stop until a real fix lands more than STOP_RADIUS_M from the
// running centroid. Only real fixes may open a stop or shift its centroid — inferred (approx)
// positions just ride along, so a guessed coordinate can never create a phantom stop.
function clusterIntoStops(photos: Photo[]): Stop[] {
  const stops: Stop[] = [];
  const centroid = { latSum: 0, lngSum: 0, count: 0 };
  let current: Stop | null = null;

  const openStop = (photo: Photo): Stop => {
    const stop: Stop = {
      key: photo.nodeUid,
      place: null,
      lat: photo.lat,
      lng: photo.lng,
      startTime: photo.takenAt,
      endTime: photo.takenAt,
      description: '',
      photos: [photo],
    };
    centroid.latSum = isRealFix(photo) ? photo.lat! : 0;
    centroid.lngSum = isRealFix(photo) ? photo.lng! : 0;
    centroid.count = isRealFix(photo) ? 1 : 0;
    stops.push(stop);
    return stop;
  };

  const movedAwayFromCentroid = (photo: Photo): boolean =>
    isRealFix(photo)
    && centroid.count > 0
    && haversineM(photo.lat!, photo.lng!, centroid.latSum / centroid.count, centroid.lngSum / centroid.count) > STOP_RADIUS_M;

  for (const photo of photos) {
    if (!current || movedAwayFromCentroid(photo)) {
      current = openStop(photo);
      continue;
    }
    current.photos.push(photo);
    current.endTime = photo.takenAt;
    if (isRealFix(photo)) {
      centroid.latSum += photo.lat!;
      centroid.lngSum += photo.lng!;
      centroid.count += 1;
      current.lat = centroid.latSum / centroid.count;
      current.lng = centroid.lngSum / centroid.count;
    } else if (current.lat == null && photo.lat != null) {
      current.lat = photo.lat; // an inferred position beats no position at all
      current.lng = photo.lng;
    }
  }
  return stops;
}

async function geocodeStopPlaces(stops: Stop[], locale: string): Promise<void> {
  for (const stop of stops) {
    if (stop.lat != null) stop.place = await reverseGeocode(stop.lat, stop.lng!, locale);
  }
}

function routeThrough(stops: Stop[]): [number, number][] {
  return stops
    .filter((stop) => stop.lat != null)
    .map((stop) => [stop.lat!, stop.lng!] as [number, number]);
}

function boundsAround(photos: Photo[]): Manifest['bounds'] {
  const positioned = photos.filter((photo) => photo.lat != null);
  if (!positioned.length) return null;
  const lats = positioned.map((photo) => photo.lat!);
  const lngs = positioned.map((photo) => photo.lng!);
  return [
    [Math.min(...lats), Math.min(...lngs)],
    [Math.max(...lats), Math.max(...lngs)],
  ];
}
