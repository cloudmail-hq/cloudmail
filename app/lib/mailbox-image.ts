import { LOOK_IMAGE_MAX_BYTES } from "shared/mailbox-look";

/** Twice the largest size it is drawn at, for sharp screens. */
const SIZE = 256;
/** A photo straight from a phone is about 5 MB; beyond this the browser may run out of memory. */
export const PICTURE_FILE_MAX = 20 * 1024 * 1024;

/** `fill` cuts to a square, for photos; `fit` keeps all of it, for wide logos. */
export type PictureFit = "fill" | "fit";

/** Where to draw a `w` by `h` picture on a square of `size`, centred. */
export function placePicture(w: number, h: number, size: number, fit: PictureFit) {
	const scale = fit === "fill" ? Math.max(size / w, size / h) : Math.min(size / w, size / h);
	const [dw, dh] = [w * scale, h * scale];
	return { x: (size - dw) / 2, y: (size - dh) / 2, w: dw, h: dh };
}

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
	new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));

/**
 * Make a chosen file into the small square picture that is uploaded.
 *
 * Drawing it again also drops what the file carried besides the picture, such
 * as where a photo was taken. A small GIF is kept as it is instead: drawing it
 * would freeze the animation and pick a frame at random.
 */
export async function squarePicture(file: Blob, fit: PictureFit): Promise<Blob> {
	if (file.type === "image/gif" && file.size > 0 && file.size <= LOOK_IMAGE_MAX_BYTES) return file;
	const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
	try {
		const canvas = document.createElement("canvas");
		canvas.width = SIZE;
		canvas.height = SIZE;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("no canvas");
		ctx.imageSmoothingQuality = "high";
		const at = placePicture(bitmap.width, bitmap.height, SIZE, fit);
		ctx.drawImage(bitmap, at.x, at.y, at.w, at.h);
		// Safari can't write WebP and answers with PNG, which is fine when small.
		const first = await encode(canvas, "image/webp", 0.9);
		if (first && first.size <= LOOK_IMAGE_MAX_BYTES) return first;
		// JPEG has no transparency: white goes behind, or it would turn black.
		ctx.globalCompositeOperation = "destination-over";
		ctx.fillStyle = "#fff";
		ctx.fillRect(0, 0, SIZE, SIZE);
		const jpeg = await encode(canvas, "image/jpeg", 0.9);
		if (!jpeg) throw new Error("no picture");
		return jpeg;
	} finally {
		bitmap.close();
	}
}
