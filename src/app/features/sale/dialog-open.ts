/** True while any dialog is open: the page's shortcuts then stay out of its way. */
export function isDialogOpen(doc: Document): boolean {
  return doc.querySelector('dialog[open]') !== null;
}
