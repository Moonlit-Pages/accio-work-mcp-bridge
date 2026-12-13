import { fail } from './errors.js';

export const DELIVERY_KINDS = Object.freeze(['text', 'images', 'video_frames']);
export const FRAME_FORMATS = Object.freeze(['jpg', 'jpeg', 'png', 'webp']);

const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'm4v',
  'mov',
  'avi',
  'mkv',
  'webm',
  'flv',
  'wmv',
  'mpeg',
  'mpg',
  '3gp',
  'ts'
]);
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff']);

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function extensionOf(value) {
  const clean = String(value ?? '')
    .split('?')[0]
    .split('#')[0]
    .replaceAll('\\', '/');
  const base = clean.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function artifactPath(artifact) {
  if (typeof artifact === 'string') return artifact;
  return artifact?.path ?? artifact?.url ?? artifact?.name ?? '';
}

function artifactMime(artifact) {
  if (!artifact || typeof artifact !== 'object') return '';
  return String(artifact.mime_type ?? artifact.mimeType ?? '').toLowerCase();
}

export function artifactMediaKind(artifact) {
  const mime = artifactMime(artifact);
  const extension = extensionOf(artifactPath(artifact));
  if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (mime === 'application/json' || extension === 'json') return 'metadata';
  return 'other';
}

export function normalizeDelivery(input) {
  if (input === undefined || input === null) return { kind: 'text' };
  if (typeof input !== 'object' || Array.isArray(input)) {
    fail('INVALID_ARGUMENT', 'delivery must be an object');
  }
  const kind = input.kind ?? 'text';
  if (!DELIVERY_KINDS.includes(kind)) {
    fail('INVALID_ARGUMENT', `delivery.kind must be one of ${DELIVERY_KINDS.join(', ')}`);
  }
  if (kind === 'text') return { kind: 'text' };
  if (kind === 'images') {
    return {
      kind,
      min_images: clampInt(input.min_images, 1, 1, 50)
    };
  }
  const frameFormat = String(input.frame_format ?? 'jpg').toLowerCase();
  if (!FRAME_FORMATS.includes(frameFormat)) {
    fail('INVALID_ARGUMENT', `delivery.frame_format must be one of ${FRAME_FORMATS.join(', ')}`);
  }
  return {
    kind,
    frame_count: clampInt(input.frame_count, 6, 1, 120),
    frame_format: frameFormat === 'jpeg' ? 'jpg' : frameFormat,
    metadata_required: input.metadata_required !== false
  };
}

function normalizeKey(value) {
  return String(value ?? '')
    .split('?')[0]
    .split('#')[0]
    .replaceAll('\\', '/')
    .toLowerCase();
}

function frameFileMatches(frameFile, imageKeys) {
  const key = normalizeKey(frameFile);
  if (!key) return false;
  if (imageKeys.has(key)) return true;
  const base = key.split('/').pop();
  return [...imageKeys].some((candidate) => candidate.split('/').pop() === base);
}

/**
 * Validate the delivered artifacts against the task's delivery policy.
 * This is a pure policy check; it never downloads or ffprobes the artifacts.
 */
export function validateDelivery({ delivery, artifacts = [], deliveryMetadata = null }) {
  const policy = delivery ?? { kind: 'text' };
  const issues = [];
  const media = (Array.isArray(artifacts) ? artifacts : []).map((artifact, index) => ({
    index,
    kind: artifactMediaKind(artifact),
    path: artifactPath(artifact),
    artifact
  }));
  const videos = media.filter((entry) => entry.kind === 'video');
  if (videos.length > 0) {
    issues.push({
      code: 'VIDEO_ARTIFACT_FORBIDDEN',
      message:
        'Raw video artifacts are forbidden. Extract frames and deliver images plus frame metadata instead.',
      artifacts: videos.map((entry) => entry.path)
    });
  }

  const images = media.filter((entry) => entry.kind === 'image');

  if (policy.kind === 'images') {
    const minimum = policy.min_images ?? 1;
    if (images.length < minimum) {
      issues.push({
        code: 'INSUFFICIENT_IMAGES',
        message: `Delivery requires at least ${minimum} image artifact(s); received ${images.length}.`,
        required: minimum,
        received: images.length
      });
    }
  }

  if (policy.kind === 'video_frames') {
    const requiredFrames = policy.frame_count ?? 6;
    if (images.length < requiredFrames) {
      issues.push({
        code: 'INSUFFICIENT_FRAMES',
        message: `Video delivery requires at least ${requiredFrames} extracted frame(s); received ${images.length}.`,
        required: requiredFrames,
        received: images.length
      });
    }

    if (policy.metadata_required !== false) {
      const metadata =
        deliveryMetadata && typeof deliveryMetadata === 'object' && !Array.isArray(deliveryMetadata)
          ? deliveryMetadata
          : null;
      if (!metadata) {
        issues.push({
          code: 'FRAME_METADATA_REQUIRED',
          message:
            'Video delivery requires delivery_metadata with frame_count and frames (index, timestamp_seconds, file).'
        });
      } else {
        const declaredCount = Number(metadata.frame_count ?? metadata.frames?.length);
        if (!Number.isFinite(declaredCount) || declaredCount < requiredFrames) {
          issues.push({
            code: 'FRAME_COUNT_MISMATCH',
            message: `delivery_metadata.frame_count must be >= ${requiredFrames}.`,
            required: requiredFrames,
            declared: Number.isFinite(declaredCount) ? declaredCount : null
          });
        }
        if (!Array.isArray(metadata.frames) || metadata.frames.length < requiredFrames) {
          issues.push({
            code: 'FRAME_METADATA_INCOMPLETE',
            message: `delivery_metadata.frames must contain at least ${requiredFrames} frame records.`,
            required: requiredFrames,
            received: Array.isArray(metadata.frames) ? metadata.frames.length : 0
          });
        } else {
          const imageKeys = new Set(images.map((entry) => normalizeKey(entry.path)).filter(Boolean));
          metadata.frames.slice(0, requiredFrames).forEach((frame, index) => {
            const file = frame?.file ?? frame?.path;
            if (!file) {
              issues.push({
                code: 'FRAME_FILE_REQUIRED',
                message: `delivery_metadata.frames[${index}] must reference an image file.`,
                frame_index: index
              });
            } else if (imageKeys.size > 0 && !frameFileMatches(file, imageKeys)) {
              issues.push({
                code: 'FRAME_FILE_NOT_DELIVERED',
                message: `delivery_metadata.frames[${index}].file is not one of the delivered image artifacts.`,
                frame_index: index,
                file
              });
            }
            if (
              frame?.timestamp_seconds === undefined &&
              frame?.timestampSeconds === undefined &&
              frame?.timestamp === undefined
            ) {
              issues.push({
                code: 'FRAME_TIMESTAMP_REQUIRED',
                message: `delivery_metadata.frames[${index}] must include timestamp_seconds.`,
                frame_index: index
              });
            }
          });
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    delivery: policy,
    image_count: images.length,
    video_count: videos.length,
    metadata_present: Boolean(deliveryMetadata),
    issues
  };
}
