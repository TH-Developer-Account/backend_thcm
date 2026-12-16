import { PDFDocument, PDFImage } from "pdf-lib";
import path from "path";
import { downloadFromS3 } from "@shared/utils/aws-s3.services";
// ADDED: "could not be included" page + logging (see appendAttachmentsToPdf).
import { StandardFonts, rgb } from "pdf-lib";
import logger from "@shared/utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
// PDF ATTACHMENT MERGER
//
// Appends user-uploaded attachments (vendor documents, deviation docs, etc.)
// to the end of an already-rendered record PDF, as extra pages:
//   - a PDF attachment's own pages are copied in as-is
//   - an image attachment (PNG/JPEG) becomes one A4 page with the image
//     scaled to fit and centered, so every page in the merged document is
//     the same size regardless of the source photo's resolution
//
// Pure with respect to layout (fitImageToA4, embedImageAttachment don't
// touch the network); appendAttachmentsToPdf itself does I/O (S3 downloads),
// so it stays the one function callers actually use.
// ─────────────────────────────────────────────────────────────────────────────

// Matches the A4 page size pdfmake renders for the record itself
// (buildVendorOnboardingDocDefinition's pageSize: "A4"), so attachment
// pages read as a continuation of the same document.
const A4_WIDTH_POINTS = 595.28;
const A4_HEIGHT_POINTS = 841.89;
const PAGE_MARGIN_POINTS = 40;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);

// pdf-lib can only embed PNG/JPEG directly — which is exactly the set of
// image types vendor uploads are restricted to (validateVendorDocumentFile),
// so no format conversion is needed here.
async function embedImageAttachment(
  mergedDoc: PDFDocument,
  fileBuffer: Buffer,
  extension: string,
): Promise<PDFImage> {
  // ADDED: go by the file's bytes first — phones often save a PNG as
  // ".jpg" (or the reverse), which made embedJpg throw "SOI not found".
  const isPng =
    fileBuffer.length > 4 &&
    fileBuffer[0] === 0x89 &&
    fileBuffer[1] === 0x50 &&
    fileBuffer[2] === 0x4e &&
    fileBuffer[3] === 0x47;
  const isJpg =
    fileBuffer.length > 3 && fileBuffer[0] === 0xff && fileBuffer[1] === 0xd8;
  if (isPng) return mergedDoc.embedPng(fileBuffer);
  if (isJpg) return mergedDoc.embedJpg(fileBuffer);

  if (extension === ".png") {
    return mergedDoc.embedPng(fileBuffer);
  }

  return mergedDoc.embedJpg(fileBuffer); // .jpg / .jpeg
}

// Scales the image to fit inside an A4 page (minus margins), preserving
// aspect ratio, and centers it on the page. `scale` is capped at 1 so a
// small image is never stretched up past its native size.
function fitImageToA4(image: PDFImage): {
  width: number;
  height: number;
  x: number;
  y: number;
} {
  const maxWidth = A4_WIDTH_POINTS - PAGE_MARGIN_POINTS * 2;
  const maxHeight = A4_HEIGHT_POINTS - PAGE_MARGIN_POINTS * 2;
  const scale = Math.min(maxWidth / image.width, maxHeight / image.height, 1);

  const width = image.width * scale;
  const height = image.height * scale;

  return {
    width,
    height,
    x: (A4_WIDTH_POINTS - width) / 2,
    y: (A4_HEIGHT_POINTS - height) / 2,
  };
}

// ADDED: one A4 page saying an attachment could not be appended, so the
// rest of the document is still delivered (see appendAttachmentsToPdf).
async function addSkippedAttachmentPage(
  mergedDoc: PDFDocument,
  fileName: string,
  reason: string,
): Promise<void> {
  const page = mergedDoc.addPage([A4_WIDTH_POINTS, A4_HEIGHT_POINTS]);
  const font = await mergedDoc.embedFont(StandardFonts.Helvetica);
  const bold = await mergedDoc.embedFont(StandardFonts.HelveticaBold);
  const top = A4_HEIGHT_POINTS - PAGE_MARGIN_POINTS - 20;
  // WinAnsi only: drop characters the standard font can't draw.
  const safe = (text: string) => text.replace(/[^\x20-\x7E]/g, "?").slice(0, 110);
  const grey = rgb(0.3, 0.3, 0.3);
  page.drawText("Attachment could not be included", {
    x: PAGE_MARGIN_POINTS,
    y: top,
    size: 14,
    font: bold,
    color: rgb(0.2, 0.2, 0.2),
  });
  page.drawText(safe(`File: ${fileName}`), { x: PAGE_MARGIN_POINTS, y: top - 24, size: 10, font, color: grey });
  page.drawText(safe(`Reason: ${reason}`), { x: PAGE_MARGIN_POINTS, y: top - 40, size: 10, font, color: grey });
  page.drawText("Open the original file from the record in the application.", {
    x: PAGE_MARGIN_POINTS,
    y: top - 56,
    size: 10,
    font,
    color: grey,
  });
}

// ADDED
const describeMergeError = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  if (/encrypted/i.test(message)) return "the PDF is password-protected";
  if (/NoSuchKey|not found|404/i.test(message)) return "the file is missing from storage";
  if (/SOI|PNG|image/i.test(message)) return "the image file is damaged or not a PNG/JPEG";
  if (/unsupported file extension/i.test(message)) return "this file type can't be added to a PDF";
  return "the file could not be read";
};

// ─────────────────────────────────────────────────────────────────────────────
// appendAttachmentsToPdf
//
// Downloads each attachment from S3 and appends it to `baseBuffer`, in the
// order given. Returns `baseBuffer` unchanged when there's nothing to
// append, so callers don't need their own empty-array check.
//
// Any attachment type other than the ones validated at upload time
// (validateVendorDocumentFile: PNG/JPEG/JPG/PDF) is out of scope here — an
// unrecognized extension is treated as a bug upstream and throws, rather
// than silently skipping a page the caller expected to see.
// ─────────────────────────────────────────────────────────────────────────────
export async function appendAttachmentsToPdf(
  baseBuffer: Buffer,
  attachmentS3Keys: string[],
): Promise<Buffer> {
  if (attachmentS3Keys.length === 0) return baseBuffer;

  const mergedDoc = await PDFDocument.load(baseBuffer);

  // ADDED: one bad attachment (password-protected PDF, damaged image, file
  // missing from S3) used to fail the WHOLE download with a 500. Each file
  // now runs in its own try: a PDF with only an owner password is copied
  // anyway (ignoreEncryption); anything else that fails gets a short
  // "could not be included" page and the rest of the document is kept.
  for (const s3Key of attachmentS3Keys) {
    try {
      const fileBuffer = await downloadFromS3(s3Key);
      const extension = path.extname(s3Key).toLowerCase();

      if (extension === ".pdf") {
        const attachmentDoc = await PDFDocument.load(fileBuffer);
        const copiedPages = await mergedDoc.copyPages(
          attachmentDoc,
          attachmentDoc.getPageIndices(),
        );
        copiedPages.forEach((page) => mergedDoc.addPage(page));
        continue;
      }

      if (!IMAGE_EXTENSIONS.has(extension)) {
        throw new Error(
          `Cannot merge attachment "${s3Key}": unsupported file extension "${extension}"`,
        );
      }

      const image = await embedImageAttachment(mergedDoc, fileBuffer, extension);
      const page = mergedDoc.addPage([A4_WIDTH_POINTS, A4_HEIGHT_POINTS]);
      const { width, height, x, y } = fitImageToA4(image);
      page.drawImage(image, { x, y, width, height });
    } catch (error) {
      const extension = path.extname(s3Key).toLowerCase();
      if (extension === ".pdf" && /encrypted/i.test((error as Error)?.message ?? "")) {
        try {
          const retryBuffer = await downloadFromS3(s3Key);
          const attachmentDoc = await PDFDocument.load(retryBuffer, {
            ignoreEncryption: true,
          });
          const copiedPages = await mergedDoc.copyPages(
            attachmentDoc,
            attachmentDoc.getPageIndices(),
          );
          copiedPages.forEach((page) => mergedDoc.addPage(page));
          continue;
        } catch (retryError) {
          error = retryError;
        }
      }
      logger.warn(
        `[pdfAttachmentMerger] Skipped attachment "${s3Key}": ${(error as Error)?.message ?? error}`,
      );
      await addSkippedAttachmentPage(mergedDoc, path.basename(s3Key), describeMergeError(error));
    }
  }

  const mergedBytes = await mergedDoc.save();
  return Buffer.from(mergedBytes);
}
