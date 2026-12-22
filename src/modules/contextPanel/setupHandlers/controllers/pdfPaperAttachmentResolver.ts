import {
  MAX_SELECTED_IMAGES,
  MAX_UPLOAD_PDF_SIZE_BYTES,
} from "../../constants";
import {
  computeSHA256Hex,
  readAttachmentBytes,
} from "../../../../services/attachmentStorage";
import {
  readZoteroAttachment,
  resolveZoteroAttachmentItem,
  zoteroAttachmentForItem,
} from "../../../../utils/zoteroAttachment";
import type { ChatAttachment, PaperContextRef } from "../../types";

type PdfPaperAttachmentResolverDeps = {
  logError?: (message: string, ...args: unknown[]) => void;
};

/** Read a live selection by ID or resolve its persisted key and verify the original. */
async function readPaperPdf(context: PaperContextRef) {
  const ref = context.zoteroAttachment;
  const source = ref
    ? resolveZoteroAttachmentItem(ref)
    : Zotero.Items.get(context.contextItemId);
  if (
    !source?.isAttachment?.() ||
    source.deleted ||
    source.attachmentContentType !== "application/pdf" ||
    (!ref && context.libraryID && context.libraryID !== source.libraryID)
  ) {
    throw new Error("The selected Zotero PDF attachment is missing.");
  }
  if (ref) {
    return {
      source,
      ...(await readZoteroAttachment(ref, readAttachmentBytes)),
    };
  }
  const path = await source.getFilePathAsync();
  if (!path) throw new Error("The selected Zotero PDF attachment is missing.");
  return { source, path, bytes: await readAttachmentBytes(path) };
}

/** Encode a rendered PDF page for a vision request. */
function bytesToPngDataUrl(bytes: Uint8Array): string | null {
  if (bytes.byteLength <= 0) return null;
  let binaryStr = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binaryStr += String.fromCharCode(
      ...bytes.subarray(i, Math.min(bytes.length, i + chunkSize)),
    );
  }
  return `data:image/png;base64,${btoa(binaryStr)}`;
}

/** Build PDF inputs from Zotero originals without copying those originals. */
export function createPdfPaperAttachmentResolver(
  deps: PdfPaperAttachmentResolverDeps = {},
): {
  resolvePdfPaperAttachments: (
    paperContexts: PaperContextRef[],
  ) => Promise<ChatAttachment[]>;
  renderPdfPagesAsImages: (
    paperContexts: PaperContextRef[],
    maxImages?: number,
  ) => Promise<string[]>;
  uploadPdfForProvider: (params: {
    apiBase: string;
    apiKey: string;
    pdfBytes: Uint8Array<ArrayBufferLike>;
    fileName: string;
  }) => Promise<{ systemMessageContent: string; label: string } | null>;
  resolvePdfBytes: (
    paperContext: PaperContextRef,
  ) => Promise<Uint8Array<ArrayBufferLike>>;
} {
  return {
    /** Capture the original PDF identity without adopting the file. */
    resolvePdfPaperAttachments: async (paperContexts) => {
      const results: ChatAttachment[] = [];
      for (const paperContext of paperContexts) {
        try {
          const {
            source,
            bytes,
            path: filePath,
          } = await readPaperPdf(paperContext);
          if (bytes.byteLength > MAX_UPLOAD_PDF_SIZE_BYTES) {
            throw new Error("The selected Zotero PDF exceeds the 50MB limit.");
          }
          const fileName = filePath.split(/[\\/]/).pop() || "document.pdf";
          results.push({
            id: `pdf-paper-${source.id || paperContext.contextItemId}-${Date.now()}`,
            name: fileName,
            mimeType: "application/pdf",
            sizeBytes: bytes.byteLength,
            category: "pdf",
            storedPath: filePath,
            zoteroAttachment: zoteroAttachmentForItem(
              source,
              paperContext.zoteroAttachment?.sha256 ||
                (await computeSHA256Hex(bytes)),
            ),
          });
        } catch (err) {
          deps.logError?.("LLM: Failed to resolve PDF paper attachment", err);
          throw err;
        }
      }
      return results;
    },
    /** Render from the currently resolved attachment. */
    renderPdfPagesAsImages: async (paperContexts, maxImages) => {
      const { renderAllPdfPages } =
        await import("../../../../agent/services/pdfPageService");
      const dataUrls: string[] = [];
      const limit = Math.max(0, Math.floor(maxImages ?? MAX_SELECTED_IMAGES));
      for (const paperContext of paperContexts) {
        if (dataUrls.length >= limit) break;
        try {
          const ref = paperContext.zoteroAttachment;
          if (ref?.sha256) await readZoteroAttachment(ref, readAttachmentBytes);
          const itemID = ref
            ? resolveZoteroAttachmentItem(ref).id
            : paperContext.contextItemId;
          const pages = await renderAllPdfPages(itemID, {
            maxPages: Math.max(0, limit - dataUrls.length),
          });
          for (const page of pages) {
            if (dataUrls.length >= limit) break;
            const bytes = await readAttachmentBytes(page.storedPath);
            const dataUrl = bytesToPngDataUrl(bytes);
            if (dataUrl) dataUrls.push(dataUrl);
          }
        } catch (err) {
          deps.logError?.(
            "LLM: Failed to render PDF pages for",
            paperContext.contextItemId,
            err,
          );
          if (paperContext.zoteroAttachment) throw err;
        }
      }
      return dataUrls;
    },
    uploadPdfForProvider: async (params) => {
      const { detectPdfUploadProvider, uploadPdfForProvider } =
        await import("../../../../utils/pdfUploadPreprocessor");
      const provider = detectPdfUploadProvider(params.apiBase);
      return uploadPdfForProvider({ provider, ...params });
    },
    /** Read the original for a provider-specific upload. */
    resolvePdfBytes: async (paperContext) => {
      return (await readPaperPdf(paperContext)).bytes;
    },
  };
}
