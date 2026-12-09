export type DeliverAction = 'download' | 'share' | 'print';

function blobUrl(bytes: Uint8Array): string {
  return URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
}

function download(bytes: Uint8Array, filename: string): void {
  const url = blobUrl(bytes);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Download, share (Web Share with the PDF file, else download) or print (blob URL in a new window). */
export async function deliverPdf(bytes: Uint8Array, filename: string, action: DeliverAction): Promise<void> {
  if (action === 'download') return download(bytes, filename);

  if (action === 'share') {
    const files = [new File([bytes as BlobPart], filename, { type: 'application/pdf' })];
    if (typeof navigator.share === 'function' && navigator.canShare?.({ files })) {
      try {
        await navigator.share({ files, title: filename });
      } catch (e) {
        // The user closing the share sheet is not an error.
        if (!(e instanceof DOMException && e.name === 'AbortError')) throw e;
      }
      return;
    }
    return download(bytes, filename);
  }

  const url = blobUrl(bytes);
  const w = window.open(url, '_blank');
  if (!w) {
    // Popup blocked: hand the file over instead.
    URL.revokeObjectURL(url);
    return download(bytes, filename);
  }
  const doPrint = () => {
    try {
      w.focus();
      w.print();
    } catch {
      // the viewer is open; the user can print from there
    }
  };
  w.addEventListener('load', doPrint, { once: true });
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
}
