import jsQR from 'jsqr';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 4096 * 4096;

/** Reads the text of the QR code in a PNG or JPEG image (e.g. the KHQR saved from the ABA app). */
export function decodeQrImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) throw new Error('ไฟล์รูปไม่ถูกต้อง');
  if (buffer.length > MAX_BYTES) throw new Error('รูปใหญ่เกิน 5 MB');
  let image;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    image = PNG.sync.read(buffer);
  } else if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    image = jpeg.decode(buffer, { useTArray: true, maxResolutionInMP: 17, maxMemoryUsageInMB: 256, formatAsRGBA: true });
  } else {
    throw new Error('รองรับเฉพาะรูป PNG หรือ JPG');
  }
  if (image.width * image.height > MAX_PIXELS) throw new Error('รูปละเอียดเกินไป');
  const data = new Uint8ClampedArray(image.data.buffer, image.data.byteOffset, image.data.length);
  const code = jsQR(data, image.width, image.height, { inversionAttempts: 'attemptBoth' });
  if (!code?.data) throw new Error('ไม่พบ QR ในรูป ลองใช้รูปที่ชัดขึ้นหรือครอปให้เห็น QR เต็มๆ');
  return code.data;
}
