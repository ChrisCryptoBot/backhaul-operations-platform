import { UPLOAD_MAX_TEXT } from "./attachments";

/**
 * What the Quote page says when a rate confirmation is not read, in words, never as a code ("daily_limit"). Two kinds: the file itself will not do (too big, too many pages, not a PDF
 * or a picture, empty): say what to send, and do not keep it; or the file is fine and the reading was not done or did not work (the day's or month's reads used up, the service busy
 * or down, reading not switched on, nothing it could make out): the file stays with the quote, to go on the load at booking, and the person types the load in. Pure.
 */
export type RateConRefusal = { text: string; keepFile: boolean };

const TYPE_IT = "Type the load in; the file stays with the quote and goes on the load when you book it.";

const REASONS: Record<string, RateConRefusal> = {
  too_big: { text: `That file is over ${UPLOAD_MAX_TEXT}. A scan at 150 dpi, or a photo of each page, fits.`, keepFile: false },
  too_many_pages: { text: "That file has more pages than a rate confirmation. Send just the rate confirmation's pages.", keepFile: false },
  unsupported_file: { text: "That is not a file the reader takes. Send a PDF, or a PNG, JPEG or WebP picture.", keepFile: false },
  empty: { text: "That file is empty. Choose it again.", keepFile: false },
  no_samples: { text: "The sample rate confirmations are on the demo desk only.", keepFile: false },
  daily_limit: { text: `Today's rate confirmation reads are used up. ${TYPE_IT}`, keepFile: true },
  month_limit: { text: `This month's rate confirmation reads are used up. ${TYPE_IT}`, keepFile: true },
  busy: { text: `The reader is busy just now. ${TYPE_IT} Or try again in a minute.`, keepFile: true },
  no_key: { text: `Reading rate confirmations is not switched on for this desk. ${TYPE_IT}`, keepFile: true },
  upstream_error: { text: `The reading service did not answer. ${TYPE_IT}`, keepFile: true },
  unreadable: { text: `The reader could not make out a load in that file. ${TYPE_IT}`, keepFile: true },
  refused: { text: `The reader would not read that file. ${TYPE_IT}`, keepFile: true }
};

export function rateConRefusal(reason: string): RateConRefusal {
  return REASONS[reason] ?? { text: `That file could not be read. ${TYPE_IT}`, keepFile: true };
}
