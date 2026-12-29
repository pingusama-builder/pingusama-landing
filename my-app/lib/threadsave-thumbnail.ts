import sharp from 'sharp';

export const maxHeroBytes = 50_000;
const edge = 512;
const eoi = Buffer.from([0xff, 0xd9]);
const comment = Buffer.from([0xff, 0xfe]);

type Thumbnail =
  | { jpeg: Buffer; source: 'plain' | 'tagged' | 'auxiliary' }
  | { error: 'jpeg_signature' | 'jpeg_dimensions' | 'jpeg_decode' | 'jpeg_size' };

// Only call after authenticating and checking the digest of the entire upload.
// The image in a phone JPEG can be valid even if it includes EXIF, XMP or
// a second (gain map) JPEG. Keep only its visible, correctly oriented pixels.
export async function prepareThumbnail(bytes: Buffer): Promise<Thumbnail> {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
      bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return { error: 'jpeg_signature' };

  try {
    const image = sharp(bytes, { limitInputPixels: edge * edge, failOn: 'warning' });
    const m = await image.metadata();
    if (m.format !== 'jpeg') return { error: 'jpeg_signature' };
    if (m.width > edge || m.height > edge) return { error: 'jpeg_dimensions' };
    // Fully decode even when no conversion is required. Reject broken scans.
    const { data, info } = await image.autoOrient().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    const auxiliary = bytes.indexOf(eoi) !== bytes.length - 2;
    if (!auxiliary && !m.exif && !m.xmp && !m.iptc && !m.icc && !m.comments?.length && !bytes.includes(comment)) {
      return { jpeg: bytes, source: 'plain' };
    }

    // Start from the pixels, never forward original metadata or appended data.
    // Try progressively smaller encodings without decoding the input again.
    for (const quality of [90, 82, 70, 55, 40, 25, 10]) {
      const jpeg = await sharp(data, { raw: info }).jpeg({ quality }).toBuffer();
      if (jpeg.length <= maxHeroBytes) return { jpeg, source: auxiliary ? 'auxiliary' : 'tagged' };
    }
    return { error: 'jpeg_size' };
  } catch (e) {
    // Sharp can enforce the pixel budget before returning metadata. A real
    // size violation is a per-image 413, not a failure of the whole sync.
    if (e instanceof Error && e.message === 'Input image exceeds pixel limit') return { error: 'jpeg_dimensions' };
    return { error: 'jpeg_decode' };
  }
}
