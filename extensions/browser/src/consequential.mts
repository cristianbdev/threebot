// Which actions ask the person first (D4). Pure: the driver describes the target from the live page, never from the
// snapshot, because a page can rename a button after the Bot read it. A floor, not a guarantee: docs/my-browser.md says so.

export type ActionKind = "pay" | "delete" | "publish" | "send" | "share" | "submit" | "unnamed" | "keyboard";

/** What is about to receive the click or key: the node under the pointer or with the focus, up to its nearest control. */
export type Target = {
  /** Accessible names of the `ref`, the node actually hit and the control around it. */
  names: string[];
  /** Whether that control is a button, link, menu item, tab, checkbox… */
  control: boolean;
  /** A link with an http(s) address: only a name that is nothing but the word counts ("Delete", not "Release notes"). */
  link: boolean;
  editable: boolean;
  /** textarea or contenteditable. */
  multiline: boolean;
  /** type=search, role=searchbox or combobox, or inside role=search. */
  search: boolean;
  /** A submit button, or a field whose Enter submits its form. */
  submits: boolean;
  form: { method: "get" | "post"; payment: boolean; submitNames: string[] } | null;
};

const WORDS: ReadonlyArray<[ActionKind, string[]]> = [
  ["pay", ["pay", "buy", "buy it", "purchase", "complete purchase", "checkout", "place order", "order now", "subscribe", "donate", "transfer", "withdraw",
    "pagar", "comprar", "realizar pedido", "suscribirse", "donar", "transferir",
    "bezahlen", "zahlen", "kaufen", "bestellen", "abonnieren", "spenden", "überweisen",
    "payer", "acheter", "commander", "s'abonner", "virer",
    "finalizar compra", "assinar", "doar",
    "betal", "betale", "kjøp", "bestill", "overfør"]],
  ["delete", ["delete", "delete account", "remove", "erase", "discard", "deactivate", "close account", "cancel subscription", "empty trash",
    "eliminar", "eliminar cuenta", "borrar", "quitar", "descartar", "desactivar",
    "löschen", "konto löschen", "entfernen", "verwerfen", "deaktivieren",
    "supprimer", "supprimer le compte", "effacer", "retirer", "désactiver",
    "excluir", "excluir conta", "apagar", "remover", "desativar",
    "slett", "slett konto", "fjern", "forkast"]],
  ["publish", ["publish", "post", "tweet", "go live", "deploy", "merge", "release",
    "publicar", "desplegar", "fusionar", "veröffentlichen", "posten", "publier", "déployer", "postar", "publiser", "legg ut"]],
  ["send", ["send", "reply", "forward", "submit", "apply", "book", "confirm", "confirm order", "confirm purchase", "confirm payment", "accept", "allow", "authorize", "approve", "grant access",
    "enviar", "responder", "reenviar", "confirmar", "firmar", "aceptar", "permitir", "autorizar", "aprobar", "reservar",
    "senden", "absenden", "antworten", "weiterleiten", "bestätigen", "akzeptieren", "erlauben", "genehmigen", "buchen",
    "envoyer", "répondre", "transférer", "confirmer", "signer", "accepter", "autoriser", "approuver", "réserver",
    "encaminhar", "assinar", "aceitar", "aprovar", "send inn", "svar", "bekreft", "godta", "tillat", "godkjenn"]],
  ["share", ["share", "invite", "compartir", "invitar", "teilen", "einladen", "partager", "inviter", "compartilhar", "convidar", "inviter"]],
];
/** Languages written without spaces: looked for anywhere in the name. */
const PARTS: ReadonlyArray<[ActionKind, string[]]> = [
  ["pay", ["支払", "購入", "注文", "支付", "付款", "购买", "下单", "결제", "구매", "주문"]],
  ["delete", ["削除", "消去", "删除", "移除", "삭제", "제거"]],
  ["publish", ["公開", "投稿", "发布", "发表", "게시", "공개"]],
  ["send", ["送信", "返信", "確認", "承認", "同意", "发送", "提交", "回复", "确认", "批准", "보내기", "전송", "제출", "확인", "승인", "동의"]],
  ["share", ["共有", "招待", "分享", "邀请", "공유", "초대"]],
];
/** "Now", which may stand before or after any of the words without changing them. */
const NOW = ["now", "ahora", "ya", "jetzt", "maintenant", "agora", "nå"];
/** What may stand around a word of PARTS, in the languages without spaces, when it is all there is. */
const AROUND = ["今すぐ", "アカウント", "お", "を", "する", "う", "い", "確定", "立即", "马上", "现在", "去", "账户", "账号", "帐户", "订单", "지금", "바로", "계정", "을", "를", "하기", "합니다"];
/** An amount of money: "Pay $49.99" is a button, whatever it costs. */
const CURRENCY = "[A-Z]{0,2}\\p{Sc}|USD|EUR|GBP|JPY|CNY|KRW|BRL|CHF|NOK|SEK|DKK|CAD|AUD|NZD|MXN|INR|PLN|kr|元|円|원";
const AMOUNT = new RegExp(`(?:${CURRENCY})\\s*\\d[\\d.,]*|\\d[\\d.,]*\\s*(?:${CURRENCY})(?![\\p{L}\\p{N}])`, "giu");

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MATCHERS = WORDS.map(([kind, words]) => {
  const any = words.map(escape).join("|"), now = NOW.join("|");
  return [kind, new RegExp(`(?<![\\p{L}\\p{N}])(?:${any})(?![\\p{L}\\p{N}])`, "iu"), new RegExp(`^(?:(?:${now}) )?(?:${any})(?: (?:${now}))?$`, "iu")] as const;
});
const FILLING = [...AROUND, ...PARTS.flatMap(([, parts]) => parts)].join("|");
const PART_MATCHERS = PARTS.map(([kind, parts]) => [kind, new RegExp(`^(?=(?:${FILLING})+$).*(?:${parts.join("|")})`, "u")] as const);

/** One spelling for what reads the same: full-width letters, soft hyphens, joiners and apostrophes. */
const readable = (name: string) => name.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/’/g, "'");
/** The words alone: no icons, arrows, punctuation, amount or a count at the end. */
const bare = (name: string) => readable(name).replace(AMOUNT, " ").replace(/\(\s*\d+\s*\)\s*$/, "")
  .replace(/[^\p{L}\p{N}\p{M}'-]+/gu, " ").trim();

/** On navigation links, pay/delete words always match inside the label ("Buy now", "Delete repository"); softer verbs require the whole label so "Release notes" stays quiet. */
const ALWAYS_INSIDE_KINDS = new Set<ActionKind>(["pay", "delete"]);

export function kindOfName(names: readonly string[], mode: boolean | "link" | "exact" = false): ActionKind | null {
  const text = names.map(readable).join(" \n ");
  const phrases = names.map(bare).filter(Boolean);
  const exact = mode === "exact";
  const link = mode === true || mode === "link";
  for (const [kind, inside, alone] of MATCHERS) {
    if (exact || (link && !ALWAYS_INSIDE_KINDS.has(kind)) ? phrases.some((phrase) => alone.test(phrase)) : inside.test(text)) return kind;
  }
  if (exact) {
    for (const [kind, alone] of PART_MATCHERS) if (phrases.some((phrase) => alone.test(phrase.replaceAll(" ", "")))) return kind;
    return null;
  }
  for (const [kind, parts] of PARTS) if (parts.some((part) => text.includes(part))) return kind;
  return null;
}

/** A click, or Enter or Space on a control. */
export function classifyActivation(target: Target): ActionKind | null {
  // Putting the caret in an editable field does not submit or trigger a button; Enter there is handled by `classifyKey`.
  if (target.editable) return null;
  if (!target.control) {
    // A plain <div> with an addEventListener handler has no DOM control attributes: ask only when its whole
    // visible text or label is one of the listed action words ("🗑 Delete account", "Pay $5 →"), leaving prose quiet.
    return kindOfName(target.names, "exact");
  }
  if (target.form?.payment && target.submits) return "pay";
  const named = kindOfName(target.names, target.link);
  if (named) return named;
  if (!target.names.some((name) => name.trim())) return "unnamed";
  return target.submits && target.form?.method === "post" ? "submit" : null;
}

/** A key on whatever has the focus. `target` is null when nothing in a page the Bot may use has it. */
export function classifyKey(key: string, modifiers: readonly string[], target: Target | null): ActionKind | null {
  const command = modifiers.some((name) => name !== "Shift");
  if (key === "Enter") {
    if (!target) return "keyboard";
    if (command) return "send"; // Control+Enter sends in most mail and chat apps.
    const said = !target.control && classifyActivation(target);
    if (said) return said;
    if (target.control && !target.editable) {
      const act = classifyActivation(target);
      if (act) return act;
      // Checkboxes, radios and sliders submit their owning form on Enter in Chrome.
      if (target.submits && target.form) {
        if (target.form.payment) return "pay";
        return kindOfName(target.form.submitNames) ?? (target.form.method === "post" ? "submit" : null);
      }
      return null;
    }
    if (target.multiline) return modifiers.includes("Shift") ? null : "send"; // Enter sends in most chats.
    if (target.search || !target.form) return target.search ? null : "submit";
    if (target.form.payment) return "pay";
    return kindOfName(target.form.submitNames) ?? (target.form.method === "post" ? "submit" : null);
  }
  if (key === "Space" && target && !target.editable) return classifyActivation(target);
  if (target?.editable) return null;
  // Outside a field, one letter or Delete can be the site's own shortcut (# deletes in Gmail).
  if (key === "Delete" || key === "Backspace") return "delete";
  return [...key].length === 1 ? "keyboard" : null;
}
