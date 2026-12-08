/**
 * How a person reaches TrueLane. A real person answers: today that is the founder. `phone` stays null until a real number is supplied, and nothing on
 * the screens claims round-the-clock cover: when someone is on call, change `hours` and the pages say so.
 */
export const CONTACT = {
  email: "superior.one.logistics@gmail.com",
  /** A real number goes here when there is one. Never a placeholder: the screens show a phone line only when this is set. */
  phone: null as string | null,
  bookingUrl: "https://calendly.com/cm145571/new-meeting",
  /** When a person is reachable, in words; null means "no hours promised". */
  hours: null as string | null
} as const;

/** A typed extension at the end of a number: "x12", "ext. 12", "ext 12", "#12". */
const EXT = /\s*(?:ext\.?|extension|x|#)\s*(\d{1,6})\s*$/i;

/**
 * Every phone on the desk reads the same way, whatever was typed: a US number (10 digits, or 11 starting with 1, or +1) as "(214) 555-0184", an extension as
 * " ext. 12", a 7-digit local number as "555-0184". Anything else (a number abroad, a partial one) is shown as typed, trimmed, so nothing is guessed. Display only: the stored text is untouched.
 */
export function phoneText(raw: string | null | undefined): string {
  const typed = (raw ?? "").trim();
  if (!typed) return "";
  const ext = EXT.exec(typed);
  const main = ext ? typed.slice(0, ext.index) : typed;
  if (/[a-z]/i.test(main)) return typed;
  let digits = main.replace(/\D/g, "");
  if (main.startsWith("+") && !main.startsWith("+1")) return typed;
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  const tail = ext ? ` ext. ${ext[1]}` : "";
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}${tail}`;
  if (digits.length === 7) return `${digits.slice(0, 3)}-${digits.slice(3)}${tail}`;
  return typed;
}

/** A tel: link dials the number, not its extension. */
export const telHref = (phone: string) => `tel:${phone.replace(EXT, "").replace(/[^\d+]/g, "")}`;
