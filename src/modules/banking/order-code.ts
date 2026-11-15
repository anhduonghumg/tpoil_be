/*
 * Mã đơn mua nhắc trong nội dung chuyển khoản.
 *
 * Mã đơn: TERM "TE2026110003-HAILINH", Mua TM "TM260900033TOANCAU" (số chạy + mã NCC). Nội dung
 * ngân hàng hay bị cắt / dính chữ ("…TM260900033TOANCAU331"), nên tìm theo đầu mã số; nhưng nếu
 * ngay sau số có đuôi mã NCC (nối bằng "-" hoặc dính liền) thì đuôi đó phải khớp với đơn —
 * "TE2026110003-ANHPHATPETRO" không phải đơn "TE2026110003-HAILINH".
 */

export type OrderMention = {
  /** Đầu mã: chữ loại đơn + phần số, vd "TE2026110003". */
  prefix: string;
  /** Đuôi viết liền sau số (đã bỏ dấu), vd "ANHPHATPETRO"; null nếu không có. */
  suffix: string | null;
};

const MENTION = /\b(T[EM])\s?(\d{6,12})(?:\s?-\s?([A-Z0-9]+)|([A-Z][A-Z0-9]*))?/g;

/** `text` phải là plainText (in hoa, bỏ dấu). */
export function extractOrderMentions(text: string): OrderMention[] {
  const seen = new Map<string, OrderMention>();
  for (const match of text.matchAll(MENTION)) {
    const mention = { prefix: `${match[1]}${match[2]}`, suffix: match[3] ?? match[4] ?? null };
    seen.set(`${mention.prefix}|${mention.suffix ?? ''}`, mention);
  }
  return [...seen.values()];
}

export const orderPrefixes = (mentions: OrderMention[]) => [
  ...new Set(mentions.map((mention) => mention.prefix)),
];

const compactCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');

export function orderMatchesMention(orderNo: string, mention: OrderMention): boolean {
  const code = compactCode(orderNo);
  if (!code.startsWith(mention.prefix)) return false;
  const rest = code.slice(mention.prefix.length);
  // Phần số phải trọn: "TE202611000" không được khớp "TE2026110003".
  if (/^\d/.test(rest)) return false;
  if (!mention.suffix || !rest) return true;
  // Đuôi có thể bị ngân hàng cắt bớt, hoặc dính thêm chữ phía sau.
  return rest.startsWith(mention.suffix) || mention.suffix.startsWith(rest);
}

export const orderMentioned = (orderNo: string, mentions: OrderMention[]) =>
  mentions.some((mention) => orderMatchesMention(orderNo, mention));
