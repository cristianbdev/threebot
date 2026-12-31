import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyActivation, classifyKey, kindOfName, type Target } from "../src/consequential.mts";
const base: Target = { names: ["Next"], control: true, link: false, editable: false, multiline: false, search: false, submits: false, form: null };
const field: Target = { ...base, names: ["Name"], control: false, editable: true };
test("names match whole words, in any of the languages", () => {
  for (const [name, kind] of [["Pay now", "pay"], ["Eliminar cuenta", "delete"], ["Löschen", "delete"], ["Envoyer", "send"], ["注文を確定", "pay"], ["삭제", "delete"], ["Bekreft", "send"], ["Publish changes", "publish"]] as const) assert.equal(kindOfName([name]), kind, name);
  for (const name of ["Shipping", "Payload docs", "Senders", "Shareholders", "Undeleted scenes", "Detalles del pedido", "Next", "Delta", "Repost guidelines"]) assert.equal(kindOfName([name]), null, name);
});
test("clicks", () => {
  assert.equal(classifyActivation({ ...base, link: true, names: ["Release notes"] }), null);
  assert.equal(classifyActivation({ ...base, link: true, names: ["Delete"] }), "delete");
  assert.equal(classifyActivation({ ...base, link: true, names: ["Delete account"] }), "delete");
  assert.equal(classifyActivation({ ...base, link: true, names: ["Buy now"] }), "pay");
  assert.equal(classifyActivation({ ...base, link: true, names: ["Pay $50"] }), "pay");
  assert.equal(classifyActivation({ ...base, link: true, names: ["Delete repository"] }), "delete");
  assert.equal(classifyActivation({ ...base, names: ["Allow"] }), "send");
  // Plain <div> with exact action text asks; ordinary prose stays quiet.
  assert.equal(classifyActivation({ ...base, control: false, names: ["Pay now"] }), "pay");
  assert.equal(classifyActivation({ ...base, control: false, names: ["Delete account"] }), "delete");
  assert.equal(classifyActivation({ ...base, control: false, names: ["Pay $50 is the total"] }), null);
  assert.equal(classifyActivation({ ...base, control: false, names: ["Plain text"] }), null);
  assert.equal(classifyActivation(base), null);
  assert.equal(classifyActivation({ ...base, names: ["", " "] }), "unnamed");
  assert.equal(classifyActivation({ ...base, names: ["wrapper", "Delete"] }), "delete");
  assert.equal(classifyActivation({ ...base, submits: true, form: { method: "post", payment: false, submitNames: [] } }), "submit");
  assert.equal(classifyActivation({ ...base, submits: true, form: { method: "get", payment: false, submitNames: [] } }), null);
  assert.equal(classifyActivation({ ...base, submits: true, form: { method: "get", payment: true, submitNames: [] } }), "pay");
  assert.equal(classifyActivation({ ...field, names: ["Send to"] }), null);
  // Putting the caret in a field of a card form pays nothing; Enter there does.
  const card: Target = { ...field, submits: true, form: { method: "post", payment: true, submitNames: [] } };
  assert.equal(classifyActivation(card), null);
  assert.equal(classifyKey("Enter", [], card), "pay");
});
test("plain text asks when one of the words is all it says, in any language and with an icon, and only then", () => {
  const kind = (name: string) => classifyActivation({ ...base, control: false, names: [name] });
  for (const [name, expected] of [
    ["  PAY \n now ", "pay"], ["🗑 Delete account", "delete"], ["Pay now →", "pay"], ["Buy now!", "pay"], ["Pay $49.99", "pay"], ["Pay 49,99 € now", "pay"],
    ["De\u00adlete account", "delete"], ["Ｄｅｌｅｔｅ", "delete"], ["Share (3)", "share"], ["Confirm order", "send"],
    ["Pagar ahora", "pay"], ["Jetzt kaufen", "pay"], ["Payer maintenant", "pay"], ["S’abonner", "pay"], ["Comprar agora", "pay"], ["Kjøp nå", "pay"],
    ["削除", "delete"], ["今すぐ購入", "pay"], ["アカウントを削除する", "delete"], ["立即购买", "pay"], ["确认支付", "pay"], ["删除账户", "delete"], ["계정 삭제", "delete"], ["결제하기", "pay"],
  ] as const) assert.equal(kind(name), expected, name);
  for (const name of ["Pay $50 is the total", "Read the post", "Post 3", "Order history", "Sort order", "Now", "$49.99", "Next", "Release notes", "How to delete things",
    "公開日は明日です", "注文番号", "确认邮件已发送给您", "공개 일정"]) assert.equal(kind(name), null, name);
  assert.equal(kindOfName(["Sort order"]), null, "nor on a button");
});
test("keys", () => {
  assert.equal(classifyKey("Enter", [], null), "keyboard");
  assert.equal(classifyKey("Enter", [], { ...field, search: true }), null);
  assert.equal(classifyKey("Enter", [], { ...field, multiline: true }), "send");
  assert.equal(classifyKey("Enter", ["Shift"], { ...field, multiline: true }), null);
  assert.equal(classifyKey("Enter", ["Control"], field), "send");
  assert.equal(classifyKey("Enter", [], field), "submit");
  assert.equal(classifyKey("Enter", [], { ...field, form: { method: "get", payment: false, submitNames: ["Buscar"] } }), null);
  assert.equal(classifyKey("Enter", [], { ...field, form: { method: "get", payment: false, submitNames: ["Delete"] } }), "delete");
  // Enter on a checkbox, radio or slider submits its owning form in Chrome.
  assert.equal(classifyKey("Enter", [], { ...base, names: ["I agree"], submits: true, form: { method: "post", payment: true, submitNames: [] } }), "pay");
  assert.equal(classifyKey("Enter", [], { ...base, names: ["I agree"], submits: true, form: { method: "get", payment: false, submitNames: ["Delete account"] } }), "delete");
  assert.equal(classifyKey("Space", [], { ...base, names: ["Pay"] }), "pay");
  assert.equal(classifyKey("Space", [], { ...base, names: ["Send"] }), "send");
  // Something that isn't a control can still have the focus and listen for keys.
  assert.equal(classifyKey("Space", [], { ...base, control: false, names: ["Send"] }), "send");
  assert.equal(classifyKey("Space", [], { ...base, control: false, names: ["Read more"] }), null);
  assert.equal(classifyKey("Enter", [], { ...base, control: false, names: ["Delete account"], form: { method: "get", payment: false, submitNames: [] } }), "delete");
  assert.equal(classifyKey("a", ["Control"], field), null);
  assert.equal(classifyKey("#", [], null), "keyboard");
  assert.equal(classifyKey("Delete", [], null), "delete");
  assert.equal(classifyKey("Tab", [], null), null);
});
