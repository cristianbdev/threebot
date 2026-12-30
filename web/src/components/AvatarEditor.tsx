import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import { Camera, ChevronRight, ExternalLink, ImageIcon, LoaderCircle, Plus, TriangleAlert, X } from "lucide-react";
import type { AvatarDefinition } from "open-bot-avatar";
import { Avatar, useLegacyValidatorRevision } from "./Avatar";
import { IconButton, Modal, Pill } from "./ui";
import { avatarShape, botColor, DEFAULT_AVATAR, isCustomColor, PICKER_COLORS, PICKER_SHAPES } from "../lib/character";
import { colorHex } from "../../../shared/avatar-color.mts";
import { avatarMaterial, type AvatarMaterialName } from "../../../shared/avatar-material.mts";
import { ColorPicker } from "./ColorPicker";
import { importDefinition, isLegacyDefinition, isObjectShape, loadLegacyValidator, OBJECT_AVATARS, objectShape, safeDefinition } from "../lib/objectAvatars";
import type { Drawing, DrawingOption } from "../lib/avatarDrawing";
import { petdexGet, petdexManifest, petdexPet, petdexRows, petdexSearch, petdexSlug, type PetdexPet } from "../lib/petdex";
import { PETDEX_COLUMNS, PETDEX_FRAME, PETDEX_SHEET_HEIGHT, PETDEX_SHEET_ROWS, PETDEX_SHEET_WIDTH } from "../../../shared/petdex-sheet.mts";
import { useT, type MessageKey, type TranslateFn } from "../i18n";
import "./avatar-editor.css";

/** The square the still was cut from, in the uploaded file's own pixels, so the animation shows the same view. */
export type AvatarCropRect = { left: number; top: number; size: number; sourceWidth: number; sourceHeight: number };
export type AvatarDraft = { shape: string; color: string; material?: AvatarMaterialName; avatarImage?: string | null; avatarPetdex?: string | null; avatarAnimation?: string | null; avatarCrop?: AvatarCropRect | null; avatarDefinition?: unknown };
export const resetAvatar = (): AvatarDraft => ({ ...DEFAULT_AVATAR, material: "flat", avatarImage: null, avatarPetdex: null, avatarAnimation: null, avatarDefinition: null });
const MATERIAL_KEYS = { flat: "bots.avatar.materialFlat", fluffy: "bots.avatar.materialFluffy", glass: "bots.avatar.materialGlass" } satisfies Record<AvatarMaterialName, MessageKey>;
const SHAPE_KEYS: Record<string, MessageKey> = {
  ball: "setup.wizard.shape.ball",
  cloud: "setup.wizard.shape.cloud",
  squircle: "setup.wizard.shape.squircle",
  spark: "bots.avatar.shape.spark",
  clover: "bots.avatar.shape.clover",
  heart: "bots.avatar.shape.heart",
  flower: "bots.avatar.shape.flower",
  drop: "setup.wizard.shape.drop",
  tablet: "bots.avatar.shape.tablet",
  wedge: "bots.avatar.shape.wedge",
  dome: "bots.avatar.shape.dome",
  star: "setup.wizard.shape.star",
  hex: "setup.wizard.shape.hex",
};
const COLOR_KEYS: Record<string, MessageKey> = {
  black: "bots.avatar.color.black",
  brown: "bots.avatar.color.brown",
  red: "bots.avatar.color.red",
  orange: "bots.avatar.color.orange",
  yellow: "bots.avatar.color.yellow",
  green: "bots.avatar.color.green",
  cyan: "bots.avatar.color.cyan",
  blue: "bots.avatar.color.blue",
  violet: "bots.avatar.color.violet",
  magenta: "bots.avatar.color.magenta",
  gray: "bots.avatar.color.gray",
};
const materialNames: AvatarMaterialName[] = ["flat", "fluffy", "glass"];
const LINK_TOKEN = "\u0000LINK\u0000";

/** A Bot drawing itself in the background: see useAvatarDrawing. */
export type DrawControls = {
  drawing: Drawing | null;
  start: (description: string) => void;
  retry: () => void;
  discard: () => void;
  use: (definition: AvatarDefinition, material?: AvatarMaterialName) => Promise<void>;
  /** The model that draws, by name, and a way to change it in Settings. */
  model?: string | null;
  changeModel?: () => void;
};

type PickerProps = {
  choiceSize?: number; shape: string; color: string; disabled?: boolean;
  onChange: (shape: string, color: string, definition?: AvatarDefinition) => void;
  /** Objects other Bots have drawn, offered for reuse. */
  shared?: AvatarDefinition[];
  /** Asks for a new object from a description. Only offered for an existing Bot. */
  draw?: DrawControls;
  /** Small labels over every group, as in the avatar editor. */
  labels?: boolean;
  /** The drawn option being looked at before Use, or null when the choice is the shape itself. */
  onPreview?: (definition: AvatarDefinition | null) => void;
};

const busyOption = (option: DrawingOption) => option.status === "drawing" || option.status === "checking" || option.status === "fixing";

export function AvatarPicker({ shape, color, onChange, disabled = false, shared = [], draw, labels = false, onPreview }: PickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState(0);
  // A drawn option is selected until another shape is picked: the shape it was picked over, or null.
  const [optionOver, setOptionOver] = useState<string | null>(shape);
  const custom = isCustomColor(color);
  const [picking, setPicking] = useState(false);
  // A colour picked that is exactly a palette swatch is stored by its name, except black: the black
  // swatch turns white in dark mode, and a picked #000000 means black.
  const pickColor = (hex: string) => onChange(shape, PICKER_COLORS.find(c => c.id !== "black" && c.value.toLowerCase() === hex)?.id ?? hex);
  const drawing = draw?.drawing ?? null;
  const options = drawing?.options ?? [];
  // The chosen option, or the first one that is ready.
  const ready = options.findIndex((option) => option.status === "ready");
  const pick = options[chosen]?.status === "ready" ? chosen : ready >= 0 ? ready : chosen;
  const picked = options[pick];
  // One selection at a time: a picked drawing, or the shape, object or saved drawing it would replace.
  const previewed = optionOver === shape && picked?.status === "ready" ? picked.definition : null;
  useEffect(() => { onPreview?.(previewed); }, [previewed, onPreview]);
  useEffect(() => () => onPreview?.(null), [onPreview]);
  const choose = (next: string, definition?: AvatarDefinition) => { setOptionOver(null); if (definition) onChange(next, color, definition); else onChange(next, color); };
  const drawControls = draw && { ...draw, start: (description: string) => { setOptionOver(shape); setChosen(0); draw.start(description); }, retry: () => { setOptionOver(shape); setChosen(0); draw.retry(); } };
  const tile = (object: AvatarDefinition, own: boolean) => <button type="button" disabled={disabled} key={`${own ? "shared" : "gallery"}-${object.id}`} className="avatar-tile avatar-object" aria-label={object.name} title={object.name} aria-pressed={!previewed && shape === objectShape(object.id)} onClick={() => choose(objectShape(object.id), own ? object : undefined)}>
    <Avatar shape={objectShape(object.id)} color={color} definition={own ? object : undefined} size={40} still />
  </button>;
  return <fieldset disabled={disabled} className={clsx("avatar-picker", labels && "avatar-picker-labelled")}>
    <legend className="sr-only">{t("bots.avatar.chooseLegend")}</legend>
    {labels && <p className="avatar-section-title" aria-hidden="true">{t("bots.avatar.shape")}</p>}
    <div className="avatar-shapes">
      {PICKER_SHAPES.map(s => <button type="button" disabled={disabled} key={s} className="avatar-tile avatar-choice" data-shape={s} onClick={() => choose(s)} aria-label={s === "t3" ? t("bots.avatar.t3AvatarAria") : t("bots.avatar.shapeAria", { shape: SHAPE_KEYS[s] ? t(SHAPE_KEYS[s]) : s })} aria-pressed={!previewed && avatarShape(shape) === s}>
        <Avatar shape={s} color={color} size={64} />
      </button>)}
    </div>
    <p className="avatar-section-title">{t("bots.avatar.objects")}</p>
    <div className="avatar-objects">{OBJECT_AVATARS.map(object => tile(object, false))}</div>
    {(shared.length > 0 || draw) && <>
      <p className="avatar-section-title">{t("bots.avatar.drawnByBots")}</p>
      <div className="avatar-objects avatar-drawn">
        {shared.map(object => tile(object, true))}
        {draw && (drawing ? (options.length ? options : [{ status: "drawing" } as DrawingOption]).map((option, index) =>
          <OptionTile key={option.thread?.id ?? index} option={option} index={index} count={Math.max(options.length, 1)} color={color} chosen={!!previewed && index === pick} disabled={disabled} onChoose={() => { setChosen(index); setOptionOver(shape); }} />)
          : <button type="button" disabled={disabled} className="avatar-tile avatar-object avatar-object-new" aria-label={t("bots.avatar.drawNew")} title={t("bots.avatar.drawNew")} aria-expanded={open} onClick={() => setOpen(value => !value)}><Plus size={20} aria-hidden="true" /></button>)}
      </div>
      {drawControls && (drawing || open) && <DrawPanel draw={drawControls} chosen={picked} color={color} disabled={disabled} onClose={() => setOpen(false)} />}
    </>}
    {labels && <p className="avatar-section-title" aria-hidden="true">{t("bots.avatar.color")}</p>}
    <div className="avatar-colors">
      {PICKER_COLORS.map(c => <button key={c.id} type="button" disabled={disabled} onClick={() => { setPicking(false); onChange(shape, c.id); }} style={{ background: botColor(c.id) }} aria-label={COLOR_KEYS[c.id] ? t(COLOR_KEYS[c.id]) : c.name} aria-pressed={color === c.id} />)}
      <button type="button" className="avatar-color-custom" disabled={disabled} data-custom={custom || undefined} onClick={() => setPicking(value => !value)}
        aria-label={custom ? t("bots.avatar.customColorValue", { hex: color.toUpperCase() }) : t("bots.avatar.customColor")} aria-pressed={custom} aria-expanded={picking} title={t("bots.avatar.customColor")}
        style={custom ? { "--custom-fill": color } as CSSProperties : undefined}>
        <span>{!custom && <Plus aria-hidden="true" />}</span>
      </button>
    </div>
    {picking && <ColorPicker value={colorHex(color)} disabled={disabled} onChange={pickColor} onClose={() => setPicking(false)}
      preview={<Avatar shape={shape} color={color} size={28} still />} />}
  </fieldset>;
}

/** One option of a drawing: a spinner while it draws, then the drawing to pick. */
function OptionTile({ option, index, count, color, chosen, disabled, onChoose }: { option: DrawingOption; index: number; count: number; color: string; chosen: boolean; disabled: boolean; onChoose: () => void }) {
  const t = useT();
  const label = count > 1 ? t("bots.avatar.optionLabel", { index: index + 1, count }) : t("bots.avatar.drawing");
  if (option.status === "ready") return <button type="button" disabled={disabled} className="avatar-tile avatar-object avatar-object-draft" data-ready aria-pressed={chosen} aria-label={t("bots.avatar.optionReadyAria", { label, name: option.definition.name })} title={option.definition.name} onClick={onChoose}>
    <Avatar shape={objectShape(option.definition.id)} color={color} definition={option.definition} size={40} still />
  </button>;
  if (option.status === "failed") return <span className="avatar-tile avatar-object avatar-object-draft" data-failed role="img" aria-label={t("bots.avatar.optionFailedAria", { label })} title={option.error}><TriangleAlert size={18} aria-hidden="true" /></span>;
  return <span className="avatar-tile avatar-object avatar-object-draft" data-pending role="img" aria-label={option.status === "fixing" ? t("bots.avatar.optionFixingAria", { label }) : t("bots.avatar.optionDrawingAria", { label })}><LoaderCircle size={20} className="animate-spin" aria-hidden="true" /></span>;
}

function useElapsed(since: string | undefined, running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!running) return; setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [running]);
  const seconds = since ? Math.max(0, Math.floor((now - Date.parse(since)) / 1000)) : 0;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function DrawPanel({ draw, chosen, color, disabled, onClose }: { draw: DrawControls; chosen?: DrawingOption; color: string; disabled: boolean; onClose: () => void }) {
  const t = useT();
  const { drawing } = draw;
  const [description, setDescription] = useState("");
  const [using, setUsing] = useState(false);
  const [error, setError] = useState("");
  const options = drawing?.options ?? [];
  const busy = !!drawing && !drawing.error && (!options.length || options.some(busyOption));
  const elapsed = useElapsed(drawing?.startedAt, busy);
  const submit = () => { const text = description.trim(); if (!text) return; draw.start(text); setDescription(""); };
  const use = async (definition: AvatarDefinition) => {
    setUsing(true); setError("");
    try { await draw.use(definition); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("bots.avatar.useError")); }
    finally { setUsing(false); }
  };
  if (!drawing) return <form className="avatar-draw" onSubmit={e => { e.preventDefault(); submit(); }}>
    <input aria-label={t("bots.avatar.describeAria")} autoFocus value={description} disabled={disabled} maxLength={200} onChange={e => setDescription(e.target.value)} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }} placeholder={t("bots.avatar.describePlaceholder")} />
    <Pill variant="ghost" disabled={disabled} onClick={onClose}>{t("common.cancel")}</Pill>
    <Pill type="submit" disabled={disabled || !description.trim()}>{t("bots.avatar.drawIt")}</Pill>
    {draw.model && <p className="avatar-draw-model">{t("bots.avatar.drawnWith", { model: draw.model })}{draw.changeModel && <> · <button type="button" disabled={disabled} onClick={draw.changeModel}>{t("bots.avatar.changeModel")}</button></>}</p>}
  </form>;
  const subject = drawing.description ? t("bots.avatar.quotedDescription", { description: drawing.description }) : t("bots.avatar.yourObject");
  const done = options.filter((option) => option.status === "ready").length;
  const failure = drawing.error ?? (options.length && options.every((option) => option.status === "failed") ? (options[0] as Extract<DrawingOption, { status: "failed" }>).error : "");
  const ready = chosen?.status === "ready" ? chosen.definition : null;
  return <div className="avatar-draw-card" role="status" aria-live="polite">
    <span className="avatar-draw-preview">
      {ready ? <Avatar shape={objectShape(ready.id)} color={color} definition={ready} size={56} />
        : failure ? <TriangleAlert size={22} aria-hidden="true" />
        : <LoaderCircle size={22} className="animate-spin" aria-hidden="true" />}
    </span>
    <span className="avatar-draw-text">
      {failure ? <><strong>{t("bots.avatar.drawFailed", { subject })}</strong><span className="avatar-draw-error">{error || failure}</span></>
        : ready ? <><strong>{ready.name}</strong><span>{busy ? t("bots.avatar.drawReadyCount", { done, total: options.length, elapsed }) : options.length > 1 ? t("bots.avatar.drawPickOne") : t("bots.avatar.drawUseSingle")}</span></>
        : <><strong>{t("bots.avatar.drawingSubject", { subject })}</strong><span>{options.some((option) => option.status === "fixing") ? t("bots.avatar.fixingProgress", { elapsed }) : t("bots.avatar.drawingProgress", { elapsed })}</span></>}
      {error && !failure && <span className="avatar-draw-error" role="alert">{error}</span>}
      {busy && <span className="avatar-draw-progress" aria-hidden="true" />}
    </span>
    <span className="avatar-draw-actions">
      {busy && !ready ? <Pill variant="ghost" disabled={disabled || !options.length} onClick={draw.discard}>{t("common.stop")}</Pill> : <>
        <Pill variant="ghost" disabled={disabled || using} onClick={draw.discard}>{t("common.discard")}</Pill>
        {drawing.description && <Pill variant="soft" disabled={disabled || using} onClick={draw.retry}>{t("common.tryAgain")}</Pill>}
        {ready && <Pill disabled={disabled || using} onClick={() => void use(ready)}>{t("bots.avatar.useAction")}</Pill>}
      </>}
    </span>
  </div>;
}

type Crop = { source: HTMLImageElement; zoom: number; x: number; y: number; data: string; animated: boolean };
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_ANIMATION_BYTES = 10 * 1024 * 1024;
/** The decoded size of a data URL's payload, not the length of its base64 text. */
const dataBytes = (data: string) => {
  const base64 = data.slice(data.indexOf(",") + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return base64.length / 4 * 3 - padding;
};

/** The message an over-large upload gets, or null when it fits; checked before the still is exported. */
export function animationSizeError(data: string, t?: TranslateFn) {
  return dataBytes(data) > MAX_ANIMATION_BYTES ? (t ? t("bots.avatar.animationTooLarge") : "Choose an animation smaller than 10 MB") : null;
}

/** The square the still is cropped to, in source pixels: the gateway cuts the animation with it. */
const cropRect = (crop: Crop): AvatarCropRect => {
  const width = crop.source.naturalWidth, height = crop.source.naturalHeight;
  const size = Math.min(width, height) / crop.zoom;
  return { left: width / 2 - size / 2 - crop.x * size, top: height / 2 - size / 2 - crop.y * size, size, sourceWidth: width, sourceHeight: height };
};

/** What the editor is waiting on; its label is the one "working on it" row, which sits outside the scrolling choices so it is always in view. */
type Work = { label: string; reading?: boolean };
function Busy({ label }: { label?: string }) {
  return <div role="status" className="avatar-busy">{label && <><span>{label}</span><span className="avatar-draw-progress" aria-hidden="true" /></>}</div>;
}

// `version` is the editor's own counter: Reset and leaving bump it, which drops a pick still downloading. `setWork` keeps Done from closing over it and names what is loading.
// Opening this tab is what asks Petdex for its pet list (see PRIVACY.md); nothing else in Threebot contacts Petdex.
function PetdexPicker({ disabled, version, resets, setWork, onUse }: { disabled: boolean; version: { current: number }; resets: number; setWork: (work: Work | null) => void; onUse: (still: string, sheet: string) => void }) {
  const t = useT();
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const [pets, setPets] = useState<Map<string, PetdexPet> | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [picked, setPicked] = useState<PetdexPet | null>(null);
  const download = useRef<AbortController | null>(null);
  // Leaving the tab bumps `version` (dropping the pick) and stops the sheet still downloading; Reset starts the box over.
  useEffect(() => () => download.current?.abort(), []);
  useEffect(() => { download.current?.abort(); setLink(""); setError(""); setPicked(null); }, [resets]);
  useEffect(() => {
    let live = true;
    petdexManifest().then(list => { if (live) setPets(list); }, () => { if (live) setListFailed(true); });
    return () => { live = false; };
  }, []);
  const use = async (text: string) => {
    const token = ++version.current; // a new submission, even a bad one, replaces the pick before it
    download.current?.abort();
    const slug = petdexSlug(text);
    if (!slug) { setWork(null); setError(t("bots.avatar.petdexInvalidLink")); return; }
    setError(""); setWork({ label: t("bots.avatar.petdexLoadingPet", { slug }) });
    const stale = () => token !== version.current;
    const cancel = download.current = new AbortController();
    let bitmap: ImageBitmap | undefined;
    try {
      const pet = await petdexPet(slug);
      if (stale()) return;
      if (!pet) { setError(t("bots.avatar.petdexNotFound", { slug })); return; }
      const blob = await petdexGet(pet.sheet, 30_000, response => response.blob(), cancel, { redirect: "error" });
      if (blob.size > MAX_IMAGE_BYTES || stale()) throw Error();
      bitmap = await createImageBitmap(blob);
      if (stale()) return;
      let rows: number;
      try { rows = petdexRows(bitmap.width, bitmap.height); } catch { setError(t("bots.avatar.petdexBadLayout")); return; }
      const frameWidth = bitmap.width / PETDEX_COLUMNS, frameHeight = bitmap.height / rows;
      const make = (width: number, height: number) => {
        const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
        const context = canvas.getContext("2d", { willReadFrequently: true }); if (!context) throw Error();
        return { canvas, context };
      };
      const draw = (context: CanvasRenderingContext2D, row: number, column: number, x: number, y: number, box: number) => {
        const scale = Math.min(box / frameWidth, box / frameHeight);
        context.drawImage(bitmap!, column * frameWidth, row * frameHeight, frameWidth, frameHeight, x + (box - frameWidth * scale) / 2, y + (box - frameHeight * scale) / 2, frameWidth * scale, frameHeight * scale);
      };
      // Rows are only partly filled (a wave may have 4 frames): the empty trailing cells would make the pet vanish, so the sheet stretches the drawn frames over all 8 cells.
      const cell = make(frameWidth, frameHeight);
      const drawn = (row: number, column: number) => {
        cell.context.clearRect(0, 0, frameWidth, frameHeight); cell.context.drawImage(bitmap!, column * frameWidth, row * frameHeight, frameWidth, frameHeight, 0, 0, frameWidth, frameHeight);
        const { data } = cell.context.getImageData(0, 0, frameWidth, frameHeight);
        let opaque = 0; for (let i = 3; i < data.length; i += 4) if (data[i] > 16) opaque++;
        return opaque > 100;
      };
      // The still is the pet at rest; the sheet holds only the rows Threebot's states play, small enough to keep with the Bot.
      const still = make(256, 256); draw(still.context, 0, 0, 0, 0, 256);
      const sheet = make(PETDEX_SHEET_WIDTH, PETDEX_SHEET_HEIGHT);
      PETDEX_SHEET_ROWS.forEach((row, index) => {
        const source = drawn(row, 0) ? row : 0; // a pet that leaves a state's row empty plays its idle row there instead
        let frames = PETDEX_COLUMNS; while (frames > 1 && !drawn(source, frames - 1)) frames--;
        for (let column = 0; column < PETDEX_COLUMNS; column++) draw(sheet.context, source, Math.floor(column * frames / PETDEX_COLUMNS), column * PETDEX_FRAME, index * PETDEX_FRAME, PETDEX_FRAME);
      });
      setPicked(pet);
      onUse(still.canvas.toDataURL("image/png"), sheet.canvas.toDataURL("image/png"));
    } catch { if (!stale()) setError(t("bots.avatar.petdexLoadError")); }
    finally { bitmap?.close(); if (token === version.current) setWork(null); }
  };
  const results = pets ? petdexSearch(pets.values(), link) : [];
  const [beforeCommunityLink, afterCommunityLink = ""] = t("bots.avatar.petdexCommunity", { link: LINK_TOKEN }).split(LINK_TOKEN);
  return <div className="avatar-upload avatar-petdex">
    <p className="avatar-section-title !mt-0">{t("bots.avatar.petdexTitle")}</p>
    <p>{beforeCommunityLink}<a href="https://petdex.dev" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline">Petdex <ExternalLink size={13} aria-hidden="true" /></a>{afterCommunityLink}</p>
    <form className="avatar-pet-link" onSubmit={event => { event.preventDefault(); void use(results.length === 1 && !link.includes("petdex.dev/") && !pets?.has(petdexSlug(link) ?? "") ? results[0].slug : link); }}>
      <input aria-label={t("bots.avatar.petdexSearchAria")} disabled={disabled} className="h-10 min-w-0 text-ellipsis flex-1 rounded-xl border border-line bg-transparent px-3 text-[16px] outline-none focus:border-line-strong" value={link} onChange={event => setLink(event.target.value)} onPaste={event => { const text = event.clipboardData.getData("text"); if (!disabled && text.includes("petdex.dev/") && petdexSlug(text) && !Array.from(event.clipboardData.files).some(file => file.type.startsWith("image/"))) { event.preventDefault(); event.stopPropagation(); setLink(text); void use(text); } }} placeholder={t("bots.avatar.petdexSearchPlaceholder")} spellCheck={false} autoComplete="off" />
      <Pill type="submit" disabled={disabled || !link.trim()}>{t("bots.avatar.petdexUsePet")}</Pill>
    </form>
    {error && <p role="alert" className="avatar-editor-error">{error}</p>}
    {picked && <p className="avatar-petdex-credit" data-petdex-credit><PetdexCredit pet={picked} using /></p>}
    {listFailed && !pets ? <p className="avatar-petdex-note">{t("bots.avatar.petdexListError")}</p>
      : !pets ? <p className="avatar-petdex-note">{t("bots.avatar.petdexLoadingList")}</p>
      : results.length === 0 ? <p className="avatar-petdex-note">{t("bots.avatar.petdexNoMatches", { query: link.trim() })}</p>
      : <ul className="avatar-petdex-list" aria-label={t("bots.avatar.petdexListAria")}>{results.map(pet => <li key={pet.slug}>
          <button type="button" disabled={disabled} aria-pressed={picked?.slug === pet.slug} onClick={() => void use(pet.slug)}><PetdexCredit pet={pet} /></button>
        </li>)}</ul>}
  </div>;
}

/** A pet's name with its credit and licence, as Petdex's list gives them. */
function PetdexCredit({ pet, using }: { pet: PetdexPet; using?: boolean }) {
  const t = useT();
  return <>
    <span className="avatar-petdex-name">{using ? t("bots.avatar.petdexUsing", { name: pet.name }) : pet.name}</span>
    <span className="avatar-petdex-meta">{pet.by ? t("bots.avatar.petdexBy", { author: pet.by }) : t("bots.avatar.petdexCreatorUnknown")} · {pet.licence ? t("bots.avatar.petdexLicence", { licence: pet.licence }) : t("bots.avatar.petdexLicenceUnknown")}</span>
  </>;
}

function AvatarImport({ color, disabled, onImport }: { color: string; disabled: boolean; onImport: (draft: AvatarDraft) => void }) {
  const t = useT();
  const [json, setJson] = useState("");
  const [error, setError] = useState("");
  const use = async () => {
    let result = importDefinition(json);
    // A drawing only the 0.2 renderer accepts needs its validator first.
    if (!result.ok) { await loadLegacyValidator(); result = importDefinition(json); }
    if (!result.ok) return setError(result.error);
    setError(""); setJson("");
    onImport({ shape: objectShape(result.definition.id), color, avatarImage: null, avatarPetdex: null, avatarAnimation: null, avatarDefinition: result.definition });
  };
  const [beforeLink, afterLink = ""] = t("bots.avatar.importHelp", { link: LINK_TOKEN }).split(LINK_TOKEN);
  return <details className="avatar-import">
    <summary>{t("bots.avatar.importSummary")}</summary>
    <p>{beforeLink}<a href="https://dominikscholz.github.io/open-bot-avatar/" target="_blank" rel="noreferrer">Open Bot Avatar</a>{afterLink}</p>
    <textarea aria-label={t("bots.avatar.importJsonAria")} rows={3} value={json} disabled={disabled} onChange={e => { setJson(e.target.value); setError(""); }} placeholder='{"version":1,"id":"box", ...}' />
    {error && <p role="alert" className="avatar-editor-error">{error}</p>}
    <Pill variant="soft" disabled={disabled || !json.trim()} onClick={() => void use()}>{t("bots.avatar.importUse")}</Pill>
  </details>;
}

export function AvatarEditor({ value, onChange, disabled = false, onPendingChange, shared, draw, actions, saveError }: { value: AvatarDraft; onChange: (value: AvatarDraft) => void; disabled?: boolean; onPendingChange?: (pending: boolean) => void; shared?: AvatarDefinition[]; draw?: DrawControls; /** Done and close, at the end of the header row on desktop. */ actions?: ReactNode; /** The dialog's failed save, shown in the editor's own error row so the fixed-size dialog never clips it. */ saveError?: string }) {
  const t = useT();
  const [tab, setTab] = useState<"bot" | "upload" | "petdex">("bot");
  const [crop, setCrop] = useState<Crop | null>(null);
  // Offered only for a GIF or WebP: the gateway keeps the motion, or says the file is a still.
  const [keepMoving, setKeepMoving] = useState(true);
  const [error, setError] = useState("");
  const [work, setWork] = useState<Work | null>(null);
  const [resets, setResets] = useState(0);
  const reading = !!work?.reading;
  // A drawn option shows here before Use, like any other choice; closing without Use keeps the saved one.
  const [drawn, setDrawn] = useState<AvatarDefinition | null>(null);
  const [drawingMaterial, setDrawingMaterial] = useState<{ startedAt?: string; material: AvatarMaterialName } | null>(null);
  const startedAt = draw?.drawing?.startedAt;
  const previewMaterial = drawn && drawingMaterial && drawingMaterial.startedAt === startedAt ? drawingMaterial.material : value.material;
  useLegacyValidatorRevision();
  const previewDefinition = safeDefinition(drawn ?? value.avatarDefinition);
  const materialAvailable = (drawn || (!value.avatarImage && !value.avatarPetdex && isObjectShape(value.shape))) && !(previewDefinition && isLegacyDefinition(previewDefinition));
  const drawWithMaterial = draw && { ...draw, use: (definition: AvatarDefinition) => draw.use(definition, previewMaterial) };
  const input = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const version = useRef(0);
  const drag = useRef<{ x: number; y: number; startX: number; startY: number } | null>(null);
  useEffect(() => () => { version.current++; }, []);
  useEffect(() => { onPendingChange?.(!!work || crop !== null); }, [work, crop, onPendingChange]);
  const load = async (file: File | undefined) => {
    if (!file || disabled) return;
    const current = ++version.current;
    setError(""); setWork({ label: t("bots.avatar.readingImage"), reading: true });
    let url: string | undefined;
    try {
      if (file.size > MAX_IMAGE_BYTES) throw Error(t("bots.avatar.imageTooLarge"));
      if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) throw Error(t("bots.avatar.imageLoadError"));
      url = URL.createObjectURL(file);
      const source = new Image(); source.src = url;
      await source.decode();
      if (!source.naturalWidth || source.naturalWidth * source.naturalHeight > 40_000_000) throw Error(t("bots.avatar.imageLoadError"));
      // A decoded data URL keeps the crop independent of the file input/object URL.
      const reader = new FileReader();
      const data = await new Promise<string>((resolve, reject) => { reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(Error(t("bots.avatar.fileReadError"))); reader.onerror = () => reject(Error(t("bots.avatar.fileReadError"))); reader.readAsDataURL(file); });
      source.src = data; await source.decode();
      if (current === version.current) { setCrop({ source, zoom: 1, x: 0, y: 0, data, animated: file.type === "image/gif" || file.type === "image/webp" }); setKeepMoving(true); setTab("upload"); }
    } catch (cause) { if (current === version.current) setError(cause instanceof Error ? cause.message : t("bots.avatar.imageLoadError")); }
    finally { if (url) URL.revokeObjectURL(url); if (current === version.current) setWork(null); }
  };
  const limitCrop = (next: Crop): Crop => {
    const min = Math.min(next.source.naturalWidth, next.source.naturalHeight);
    const maxX = (next.source.naturalWidth * next.zoom / min - 1) / 2;
    const maxY = (next.source.naturalHeight * next.zoom / min - 1) / 2;
    return { ...next, x: Math.max(-maxX, Math.min(maxX, next.x)), y: Math.max(-maxY, Math.min(maxY, next.y)) };
  };
  const setAvatar = () => {
    if (!crop) return;
    const moving = crop.animated && keepMoving;
    // Checked outside the export's try, so this message is the one shown.
    const tooBig = moving ? animationSizeError(crop.data, t) : null;
    if (tooBig) { setError(tooBig); return; }
    try {
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1024;
      const ctx = canvas.getContext("2d"); if (!ctx) throw Error(t("bots.avatar.exportError"));
      const scale = 1024 * crop.zoom / Math.min(crop.source.naturalWidth, crop.source.naturalHeight);
      const w = crop.source.naturalWidth * scale, h = crop.source.naturalHeight * scale;
      ctx.drawImage(crop.source, (1024 - w) / 2 + crop.x * 1024, (1024 - h) / 2 + crop.y * 1024, w, h);
      // A file the gateway cannot keep moving fails the save with its own message; the still is unchanged then.
      onChange({ ...value, avatarImage: canvas.toDataURL("image/png"), avatarPetdex: null, ...(moving ? { avatarAnimation: crop.data, avatarCrop: cropRect(crop) } : { avatarAnimation: null }) });
      setCrop(null);
    } catch { setError(t("bots.avatar.exportError")); }
  };
  const reset = () => { version.current++; setWork(null); setCrop(null); setError(""); setResets(count => count + 1); onChange(resetAvatar()); };
  const tabs = <div className="avatar-tabs" role="tablist" aria-label={t("bots.avatar.sourceAria")}>
    <button type="button" role="tab" aria-selected={tab === "bot"} disabled={disabled} onClick={() => { version.current++; setWork(null); setCrop(null); setError(""); setTab("bot"); }}><span className="avatar-desktop">{t("nav.commandPalette.kindBot")}</span><span className="avatar-mobile">{t("bots.avatar.shape")}</span></button>
    <button type="button" role="tab" aria-selected={tab === "upload"} disabled={disabled} onClick={() => { if (tab === "petdex") { version.current++; setWork(null); } setError(""); setTab("upload"); }}>{t("bots.avatar.tabUpload")}</button>
    <button type="button" role="tab" aria-selected={tab === "petdex"} disabled={disabled} onClick={() => { if (tab === "petdex") return; version.current++; setWork(null); setCrop(null); setError(""); setTab("petdex"); }}>{t("bots.avatar.petdex")}</button>
  </div>;
  // One surface: the preview on the left (on top on mobile), the header row and the choices beside it.
  return <div className="avatar-editor" onPaste={e => { const file = Array.from(e.clipboardData.files).find(f => f.type.startsWith("image/")); if (file) { e.preventDefault(); void load(file); } }}>
    <div className="avatar-editor-head">
      {tabs}
      <span className="avatar-desktop avatar-editor-actions"><button type="button" className="avatar-editor-reset" disabled={disabled} onClick={reset}>{t("common.reset")}</button>{actions}</span>
    </div>
    <div className="avatar-editor-preview" aria-label={t("bots.avatar.previewAria")}><Avatar shape={drawn ? objectShape(drawn.id) : value.shape} color={value.color} material={previewMaterial} picture={drawn ? null : value.avatarImage} petdex={drawn ? null : value.avatarPetdex} animation={drawn ? null : value.avatarAnimation} definition={drawn ?? value.avatarDefinition} size={112} /></div>
    <Busy label={work?.label} />
    <div className="avatar-editor-body">
      {tab === "bot" && materialAvailable && <fieldset className="mb-4 flex flex-wrap gap-2" disabled={disabled}>
        <legend className="avatar-section-title !mt-0">{t("bots.avatar.materialTitle")}</legend>
        {materialNames.map(material => <Pill key={material} variant={avatarMaterial(previewMaterial) === material ? "primary" : "soft"} aria-pressed={avatarMaterial(previewMaterial) === material} onClick={() => drawn ? setDrawingMaterial({ startedAt, material }) : onChange({ ...value, material })}>{t(MATERIAL_KEYS[material])}</Pill>)}
      </fieldset>}
      {tab === "bot" ? <AvatarPicker labels shape={value.shape} color={value.color} disabled={disabled} shared={shared} draw={drawWithMaterial} onPreview={setDrawn} onChange={(shape, color, definition) => onChange({ ...value, shape, color, avatarImage: null, avatarPetdex: null, avatarAnimation: null, avatarDefinition: definition ?? (shape === value.shape ? value.avatarDefinition : null) })} /> : tab === "petdex" ? <PetdexPicker disabled={disabled} version={version} resets={resets} setWork={setWork} onUse={(avatarImage, avatarPetdex) => onChange({ ...value, avatarImage, avatarPetdex, avatarAnimation: null, avatarDefinition: null })} /> : <div className={clsx("avatar-upload", reading && "opacity-50")} onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); void load(e.dataTransfer.files[0]); }}>
        {crop ? <>
          <div className="avatar-crop" aria-label={t("bots.avatar.dragToReposition")} onPointerDown={e => { if (disabled) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, startX: crop.x, startY: crop.y }; }} onPointerMove={e => { if (!drag.current) return; const size = e.currentTarget.clientWidth; setCrop(limitCrop({ ...crop, x: drag.current.startX + (e.clientX - drag.current.x) / size, y: drag.current.startY + (e.clientY - drag.current.y) / size })); }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
            <img draggable={false} alt="" src={crop.source.src} style={{ width: `${100 * crop.source.naturalWidth / Math.min(crop.source.naturalWidth, crop.source.naturalHeight) * crop.zoom}%`, maxWidth: "none", transform: `translate(calc(-50% + ${crop.x * 240}px), calc(-50% + ${crop.y * 240}px))` }} />
          </div>
          <p>{t("bots.avatar.dragToReposition")}</p>
          <label className="avatar-zoom">{t("bots.avatar.zoom")}<input aria-label={t("bots.avatar.zoom")} type="range" min="1" max="4" step="0.01" value={crop.zoom} disabled={disabled} onChange={e => setCrop(limitCrop({ ...crop, zoom: Number(e.target.value) }))} /></label>
          {crop.animated && <>
            <label className="avatar-keep-moving"><input type="checkbox" checked={keepMoving} disabled={disabled} onChange={e => setKeepMoving(e.target.checked)} /><span>{t("bots.avatar.keepMoving")}</span></label>
            <p className="avatar-keep-moving-hint">{keepMoving ? t("bots.avatar.keepMovingOn") : t("bots.avatar.keepMovingOff")}</p>
          </>}
          <div className="flex justify-center gap-2"><Pill variant="soft" disabled={disabled} onClick={() => setCrop(null)}>{t("common.cancel")}</Pill><Pill disabled={disabled} onClick={setAvatar}>{t("bots.avatar.setAvatar")}</Pill></div>
        </> : <>
          <div className="avatar-desktop avatar-drop"><p>{t("bots.avatar.dropImage")}</p><span>{t("bots.avatar.or")}</span><Pill variant="soft" disabled={disabled || reading} onClick={() => input.current?.click()}>{t("bots.avatar.browseFiles")}</Pill></div>
          <div className="avatar-mobile avatar-photo-actions"><button type="button" disabled={disabled || reading} onClick={() => input.current?.click()}><ImageIcon size={20} aria-hidden="true" /><span>{t("bots.avatar.chooseFromPhotos")}</span><ChevronRight size={18} aria-hidden="true" /></button><button type="button" disabled={disabled || reading} onClick={() => camera.current?.click()}><Camera size={20} aria-hidden="true" /><span>{t("chat.composer.takePhoto")}</span><ChevronRight size={18} aria-hidden="true" /></button></div>
          <p className="avatar-mobile avatar-upload-hint">{t("bots.avatar.uploadHint")}</p>
        </>}
        <input ref={input} hidden aria-label={t("bots.avatar.browseFiles")} type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={disabled} onChange={e => { void load(e.target.files?.[0]); e.target.value = ""; }} />
        <input ref={camera} hidden aria-label={t("chat.composer.takePhoto")} type="file" accept="image/*" capture="environment" disabled={disabled} onChange={e => { void load(e.target.files?.[0]); e.target.value = ""; }} />
      </div>}
      {tab === "bot" && <AvatarImport color={value.color} disabled={disabled} onImport={imported => onChange({ ...value, ...imported })} />}
      {tab === "bot" && <button type="button" className="avatar-mobile avatar-reset" disabled={disabled} onClick={reset}>{t("bots.avatar.resetToDefault")}</button>}
    </div>
    {(saveError || error) && <p role="alert" className="avatar-editor-error">{saveError || error}</p>}
  </div>;
}

export function AvatarEditorDialog({ initial, onSave, onClose, shared, draw }: { initial: AvatarDraft; onSave: (draft: AvatarDraft) => Promise<void>; onClose: () => void; shared?: AvatarDefinition[]; draw?: Omit<DrawControls, "use"> }) {
  const t = useT();
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const changed = draft.shape !== initial.shape || draft.color !== initial.color || avatarMaterial(draft.material) !== avatarMaterial(initial.material) || (draft.avatarImage ?? null) !== (initial.avatarImage ?? null) || (draft.avatarPetdex ?? null) !== (initial.avatarPetdex ?? null) || (draft.avatarAnimation ?? null) !== (initial.avatarAnimation ?? null) || (draft.avatarDefinition ?? null) !== (initial.avatarDefinition ?? null);
  const close = () => { if (!saving) onClose(); };
  const save = async () => {
    if (saving || pending) return;
    if (!changed) { close(); return; }
    setSaving(true); setError("");
    try { await onSave(draft); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("bots.avatar.saveError")); setSaving(false); }
  };
  // Use saves the drawing and its chosen colour and material, then clears the job.
  const use = async (definition: AvatarDefinition, material?: AvatarMaterialName) => {
    const next = { ...draft, shape: objectShape(definition.id), material, avatarImage: null, avatarPetdex: null, avatarAnimation: null, avatarDefinition: definition };
    await onSave(next);
    setDraft(next);
    draw?.discard();
  };
  const done = <Pill disabled={saving || pending} onClick={() => void save()}>{t("common.done")}</Pill>;
  // Mobile keeps the sheet's own header (Back, title, Done); desktop puts Done and close on the editor's header row.
  return <Modal title={t("bots.edit.avatar")} className="avatar-editor-sheet w-[560px]" onClose={close} onBack={close} headerActions={done}>
    <div className="dialog-body"><AvatarEditor value={draft} onChange={setDraft} disabled={saving} onPendingChange={setPending} saveError={error} shared={shared} draw={draw && { ...draw, use }} actions={<>{done}<IconButton className="avatar-editor-close" onClick={close} aria-label={t("common.close")}><X size={16} /></IconButton></>} /></div>
  </Modal>;
}
