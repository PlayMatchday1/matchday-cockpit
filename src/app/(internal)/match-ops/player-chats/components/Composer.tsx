"use client";

// Composer at the bottom of the conversation pane. Two modes:
//
//   text mode (default): paperclip + auto-expanding textarea + round
//                        mint send button. Enter to send, Shift+Enter
//                        for newline. SMS-only segment counter under
//                        the row.
//
//   media mode (after picking a file via the paperclip, drag-drop,
//                        or Cmd+V paste): kind-aware preview block
//                        (thumbnail for image, inline player for
//                        video, file-icon card for audio + document)
//                        + optional caption textarea + Send. X
//                        cancels back to text mode.
//
// Three entry points for selecting a file, all routed through one
// shared onFileSelected helper:
//   1. Paperclip → <input type="file"> picker
//   2. Drag-and-drop onto the composer (desktop)
//   3. Cmd+V paste into either textarea (desktop)
//
// Per-kind rules (mirrors src/lib/whatsappMediaKind.ts):
//   image     JPEG/PNG, ≤ 5 MB.   Client compresses to fit.
//   video     MP4/3GPP, ≤ 16 MB.  iOS .mov rejected with conversion hint.
//   audio     AAC/MP3/MP4/AMR/OGG, ≤ 16 MB. NO caption (Meta spec).
//   document  Broad MIME, ≤ 100 MB.
// Server (/api/crm/send-media) re-validates the same rules.
//
// Client-side image compression: iPhone camera roll photos routinely
// exceed 5 MB. Before validation we resize images to a 1920 px
// longest-edge JPEG and walk a quality ladder (0.85 → 0.7 → 0.55 →
// 0.4) until the result is under 5 MB. Skipped for non-image kinds.
//
// WhatsApp 24-hour window: when expired, BOTH modes are disabled and
// the muted info banner explains why. Server enforces the same rule
// and 422s if violated; the client check just avoids the round-trip.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowRight,
  ArrowUp,
  Clock,
  FileText,
  LayoutTemplate,
  MessageSquareText,
  Music,
  Paperclip,
  X,
} from "lucide-react";
import { freshAccessToken } from "@/lib/crmSession";
import type { CrmChannel } from "@/components/ChannelChip";
import type { ConversationMessage } from "./MessageBubble";
import {
  classifyOutboundMime,
  COMPOSER_ACCEPT_ATTR,
  MEDIA_BYTE_LIMITS,
  type OutboundMediaKind,
} from "@/lib/whatsappMediaKind";
import { formatBytes, maybeCompressImage } from "@/lib/imageCompression";
import TemplatesPicker from "./TemplatesPicker";
import TemplateSendModal from "./TemplateSendModal";
import RefundAction from "./RefundAction";
import { WHATSAPP_TEMPLATES } from "@/lib/whatsappTemplates";
import { closedWindowText, windowPill } from "@/lib/inbox2Model";

const GSM7_RX =
  /^[\n\rA-Za-z0-9 @£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./:;<=>?¡ÄÖÑÜ§¿äöñüà€\\[\]{}|~^]*$/;

function smsBudget(body: string): {
  encoding: "gsm7" | "ucs2";
  segmentSize: number;
  segments: number;
} {
  const encoding = GSM7_RX.test(body) ? "gsm7" : "ucs2";
  const segmentSize = encoding === "gsm7" ? 160 : 70;
  const len = body.length;
  const segments = len === 0 ? 0 : Math.ceil(len / segmentSize);
  return { encoding, segmentSize, segments };
}

const MAX_IMAGE_BYTES = MEDIA_BYTE_LIMITS.image;
const CAPTION_MAX = 1024;
const WINDOW_SOON_MS = 2 * 60 * 60 * 1000; // "closing soon" threshold (Step 3b)

function fmtRemaining(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

async function bearerHeaders(): Promise<Record<string, string> | null> {
  const token = await freshAccessToken();
  if (!token) return null;
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function bearerHeadersMultipart(): Promise<Record<string, string> | null> {
  const token = await freshAccessToken();
  if (!token) return null;
  return { Authorization: `Bearer ${token}` };
}

export default function Composer({
  threadId,
  appUserId,
  canSendMessages,
  channel,
  whatsappWindowExpired,
  customerName,
  onSent,
  bodyValue,
  onBodyChange,
  windowClosesInMs,
  sendLabel,
  compact = false,
  onOpenInFullPane,
  refundAction,
  beforeSend,
  variant,
  quickActions,
  aboveBox,
  latestInboundAt,
}: {
  threadId: string;
  appUserId: string | null;
  // Phase 19 Step 1: the SEND right (distinct from read). Courtesy-grey only — /api/crm/send is
  // the real gate. When false the composer is disabled with a stated reason and no send fires.
  canSendMessages: boolean;
  channel: CrmChannel;
  whatsappWindowExpired: boolean;
  // First name of the thread's linked player, "" if none. Pre-fills
  // the customer_name variable in the WhatsApp template modal.
  customerName: string;
  onSent: (m: ConversationMessage) => void;
  // Phase 19 Step 3b — optional CONTROLLED body. When onBodyChange is given the text lives in the
  // parent (the provider's per-thread draft), so it survives navigation/reload and is cleared ONLY
  // on a confirmed send. Omitted → the composer keeps its own state (CrmClient, unchanged).
  bodyValue?: string;
  onBodyChange?: (text: string) => void;
  // Ms until the WhatsApp window closes (null = no window). Under 2h shows a "closing soon" warning
  // with the real time; drives nothing else — expiry is still `whatsappWindowExpired`.
  windowClosesInMs?: number | null;
  // When set, the Send button NAMES the recipient (dock requirement). Omitted → icon-only.
  sendLabel?: string;
  // Tighter layout for the dock; also hides the media/template affordances (text-reply surface).
  compact?: boolean;
  // Compact ONLY: the expired-window escape is a plain navigation to the full pane (where the
  // approved-template send lives) — NOT a modal that appears to send from the dock.
  onOpenInFullPane?: () => void;
  // The thread's messages, for the Claude draft card (full pane only). Omitted → no card.
  draftMessages?: ConversationMessage[];
  // An eligible membership refund on this chat's latest draft (thread detail attention.refund), or null.
  refundAction?: { draft_id: string; amount_cents: number | null } | null;
  // 2.0 only: shown just before Send (the "Save as the bot's answer" tick box, Ryan 2026-11-29).
  beforeSend?: React.ReactNode;
  // PLAYER CHATS 2.0 (Figma 20851:225, 20852:322). The same composer — the same submitText,
  // submitMedia, template modal and every guard — laid out as the frame: the Suggested reply card,
  // anything the page puts above the box (Give credit), then one box with the quick actions under
  // the text, the WhatsApp window pill and Send. A closed window replaces the box with the template
  // picker and frame 3's explanation, never a free-text box that fails on send.
  variant?: "v2";
  quickActions?: React.ReactNode;
  aboveBox?: React.ReactNode;
  latestInboundAt?: string | null;
}) {
  const [internalBody, setInternalBody] = useState("");
  const controlled = onBodyChange !== undefined;
  const body = controlled ? bodyValue ?? "" : internalBody;
  const setBody = useCallback(
    (v: string) => (onBodyChange ? onBodyChange(v) : setInternalBody(v)),
    [onBodyChange],
  );
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The Claude draft currently in the reply box (set by "Use draft"). Sent along as draft_id so the
  // server records whether it went out unchanged or edited. Cleared on send, discard and switch.
  const [usedDraftId, setUsedDraftId] = useState<string | null>(null);
  // The server 422'd this send as an EXPIRED window while the client believed it open (the window
  // closed between the client check and the request). This flips the composer to the expired state
  // — NOT a generic send failure, and NOT a failed bubble — and keeps the draft. Cleared on thread
  // switch and when the window is clearly open again (a fresh inbound; see the effect below).
  const [serverClosedWindow, setServerClosedWindow] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  // Media-mode state. file is the picked Blob (image: post-
  // compression; others: as-picked). caption is the optional caption
  // — hidden in the UI for audio since Meta does not allow it.
  // previewUrl is the object URL used by the image/video preview.
  // originalSize is the pre-compression byte count for the
  // "compressed from X to Y" hint (image-only).
  const [file, setFile] = useState<File | null>(null);
  const [caption, setCaption] = useState("");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [originalSize, setOriginalSize] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // EFFECTIVE expired: the client's own 24h computation OR a server 422 that told us the window
  // closed mid-send. Drives the disabled state, the placeholder, and the expired banner.
  const windowExpired = whatsappWindowExpired || serverClosedWindow;
  // A prior server-close flag is stale once the window is clearly open again — a fresh inbound
  // pushes >2h of runway back onto windowClosesInMs. Clear it then.
  useEffect(() => {
    if (windowClosesInMs != null && windowClosesInMs > WINDOW_SOON_MS) setServerClosedWindow(false);
  }, [windowClosesInMs]);
  // Media send only on WhatsApp threads inside the 24-hour window. The compact dock is a text-reply
  // surface — no media/template affordances there (Step 3b); the full pane keeps them.
  const canSendMedia = channel === "whatsapp" && !windowExpired && !compact;

  // Drag-and-drop state. dragCounterRef compensates for the React
  // dragenter/dragleave child-traversal flicker by tracking how many
  // active enter/leave pairs are outstanding.
  const [dragActive, setDragActive] = useState(false);
  const dragCounterRef = useRef(0);

  // Canned-response picker. Visible on both channels; image templates
  // gate inside the picker based on canSendMedia.
  const [templatesOpen, setTemplatesOpen] = useState(false);

  // WhatsApp approved-template send modal. WhatsApp-only; the one path
  // allowed outside the 24-hour window, so it's enabled regardless of
  // whatsappWindowExpired.
  const [templateSendOpen, setTemplateSendOpen] = useState(false);
  const isWhatsApp = channel === "whatsapp";

  // Kind is derived from the picked file's MIME at render time.
  const kind: OutboundMediaKind | null = useMemo(() => {
    if (!file) return null;
    const c = classifyOutboundMime(file.type);
    return c.ok ? c.kind : null;
  }, [file]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    /* THE FLOOR, NOT THE PLACEHOLDER, IS WHY THE DOCK'S EMPTY BOX WAS TWO LINES TALL. An empty
     * textarea's scrollHeight is one line; Math.max(80, …) then doubled it. 80px is right in the
     * full pane, which has the room and is where an operator writes at length. In a 360px dock it
     * is two blank lines standing where messages should be. Measured empty: 80px before, 44 after;
     * the box still grows to 240 as you type, in both. */
    const floor = compact ? 44 : 80;
    const next = Math.min(240, Math.max(floor, ta.scrollHeight));
    ta.style.height = `${next}px`;
  }, [body, compact]);

  // Object URL for image/video previews. Audio + document don't need
  // one (they render a file-icon card), but creating it unconditionally
  // is cheap and keeps the cleanup logic single-pathed.
  useEffect(() => {
    if (!file) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  // Reset media/error state when switching threads. The body is cleared here ONLY when uncontrolled
  // — a controlled (provider-draft-backed) composer keys its text by thread, so the parent already
  // shows the right draft and force-clearing would wipe it (Step 3b).
  useEffect(() => {
    if (!controlled) setInternalBody("");
    setError(null);
    setFile(null);
    setCaption("");
    setOriginalSize(null);
    setDragActive(false);
    setServerClosedWindow(false); // a new thread has its own window
    setUsedDraftId(null);
    dragCounterRef.current = 0;
  }, [threadId, controlled]);

  const budget = useMemo(() => smsBudget(body), [body]);

  // ---------------- shared file-selection helper ----------------
  // All three entry points flow through this. Classifies MIME,
  // validates size against the per-kind cap, compresses for images,
  // then populates preview state. Does NOT touch caption — paste-
  // while-preview preserves the operator's typed caption.
  const onFileSelected = useCallback(async (picked: File): Promise<void> => {
    setError(null);
    if (picked.size === 0) {
      setError("File is empty.");
      return;
    }
    const c = classifyOutboundMime(picked.type);
    if (!c.ok) {
      setError(c.error);
      return;
    }

    let finalFile: File = picked;
    let originalBytes: number | null = null;

    // Compression only for images. Other kinds are passed through
    // verbatim — Meta accepts them up to the per-kind size cap.
    if (c.kind === "image") {
      try {
        const compressed = await maybeCompressImage(picked, MAX_IMAGE_BYTES);
        if (compressed) {
          finalFile = compressed;
          originalBytes = picked.size;
        }
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to process image.",
        );
        return;
      }
    }

    const cap = MEDIA_BYTE_LIMITS[c.kind];
    if (finalFile.size > cap) {
      setError(
        c.kind === "image"
          ? "Image too large even after compression."
          : `${c.kind} exceeds ${cap / (1024 * 1024)} MB limit.`,
      );
      return;
    }

    setFile(finalFile);
    setOriginalSize(originalBytes);
  }, []);

  // ---------------- text-mode submit ----------------
  const disabled = sending || !appUserId || !canSendMessages || windowExpired;
  const placeholder = !appUserId
    ? "Sign in to send."
    : !canSendMessages
      ? "You don't have permission to send messages (read-only)."
      : windowExpired
        ? "WhatsApp session expired — player must message first."
        // THE DOCK IS 360px WIDE. The full sentence wraps to four lines there and the empty box
        // stands 112px tall — taller than two messages, in a panel whose whole point is the
        // messages. The keyboard shortcuts are the same in both; only the full pane has room to
        // print them.
        : compact
          ? "Type a reply…"
          : "Type a reply. Enter to send, Shift+Enter for newline.";

  const submitText = useCallback(async () => {
    if (sending) return;
    if (!canSendMessages) return; // no send path without the SEND right (route also 403s)
    if (whatsappWindowExpired) return; // re-evaluate the 24h window AT send time (the window can
    // close while typing); the button is already disabled, this also covers the Enter path. Server 422s too.
    if (!body.trim()) return;
    setSending(true);
    setError(null);
    const headers = await bearerHeaders();
    if (!headers) {
      setError("No active session — sign in again.");
      setSending(false);
      return;
    }
    try {
      const res = await fetch("/api/crm/send", {
        method: "POST",
        headers,
        body: JSON.stringify({ thread_id: threadId, body, ...(usedDraftId ? { draft_id: usedDraftId } : {}) }),
      });
      const j = (await res.json().catch(() => ({}))) as {
        message?: ConversationMessage;
        error?: string;
        send_error?: string;
        reason?: string;
      };
      if (!res.ok) {
        // A 422 for a window that closed between the client check and the server (the race) is NOT a
        // delivery failure: no row was inserted, so there is NO bubble and NO Resend (resending would
        // just 422 again). Flip to the expired state and KEEP the draft — don't surface it as a
        // generic send error.
        if (res.status === 422 && (j.reason === "window_expired" || j.reason === "no_inbound")) {
          setServerClosedWindow(true);
          return;
        }
        throw new Error(j.send_error || j.error || `HTTP ${res.status}`);
      }
      if (j.message) onSent(j.message);
      setBody("");
      setUsedDraftId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }, [body, sending, threadId, onSent, canSendMessages, whatsappWindowExpired, usedDraftId, setBody]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void submitText();
      }
    },
    [submitText],
  );

  // ---------------- media-mode flow ----------------
  const openFilePicker = useCallback(() => {
    setError(null);
    fileInputRef.current?.click();
  }, []);

  const onFilePicked = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const f = e.target.files?.[0];
      // Reset the input so picking the same file again still fires
      // onChange (browsers skip the event if value is unchanged).
      e.target.value = "";
      if (!f) return;
      void onFileSelected(f);
    },
    [onFileSelected],
  );

  const cancelMedia = useCallback(() => {
    setFile(null);
    setCaption("");
    setOriginalSize(null);
    setError(null);
  }, []);

  const submitMedia = useCallback(async () => {
    if (sending || !file || !kind) return;
    // Audio cannot carry captions; server will drop it but make the
    // intent obvious by clearing here too.
    const effectiveCaption = kind === "audio" ? "" : caption;
    if (effectiveCaption.length > CAPTION_MAX) {
      setError(`Caption exceeds ${CAPTION_MAX} chars.`);
      return;
    }
    setSending(true);
    setError(null);
    const headers = await bearerHeadersMultipart();
    if (!headers) {
      setError("No active session — sign in again.");
      setSending(false);
      return;
    }
    try {
      const form = new FormData();
      form.append("thread_id", threadId);
      form.append("file", file);
      form.append("caption", effectiveCaption);
      const res = await fetch("/api/crm/send-media", {
        method: "POST",
        headers,
        body: form,
      });
      const j = (await res.json().catch(() => ({}))) as {
        message?: ConversationMessage;
        error?: string;
        storage_uploaded?: boolean;
      };
      if (!res.ok) {
        throw new Error(j.error || `HTTP ${res.status}`);
      }
      if (j.message) onSent(j.message);
      setFile(null);
      setCaption("");
      setOriginalSize(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // Keep file + caption so operator can retry without re-picking.
    } finally {
      setSending(false);
    }
  }, [file, kind, caption, threadId, sending, onSent]);

  // ---------------- drag-and-drop ----------------
  const onDragEnter = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canSendMedia) return;
      dragCounterRef.current += 1;
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files")) {
        setDragActive(true);
      }
    },
    [canSendMedia],
  );

  const onDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canSendMedia) return;
      // preventDefault on dragover is required to enable drop.
      e.preventDefault();
    },
    [canSendMedia],
  );

  const onDragLeave = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canSendMedia) return;
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) {
        setDragActive(false);
      }
    },
    [canSendMedia],
  );

  const onDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canSendMedia) return;
      e.preventDefault();
      dragCounterRef.current = 0;
      setDragActive(false);
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      // Any file kind: onFileSelected classifies and surfaces a
      // per-MIME error if the type isn't accepted.
      void onFileSelected(f);
    },
    [canSendMedia, onFileSelected],
  );

  // ---------------- paste-from-clipboard ----------------
  // Shared by the text-mode textarea and the caption textarea. Any
  // clipboard "file" item routes through onFileSelected. Text items
  // fall through so default paste still works.
  const onPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!canSendMedia) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind !== "file") continue;
        const f = it.getAsFile();
        if (f) {
          e.preventDefault();
          void onFileSelected(f);
          return;
        }
      }
      // No file — let the default text paste behavior proceed.
    },
    [canSendMedia, onFileSelected],
  );

  // THE SUGGESTED REPLY BOX IS GONE (Ryan, 2026-11-29). The bot's replies in the auto categories keep
  // going out on their own; a person writes everything else. What's left is the one money button with no
  // other home, an eligible membership refund, which fills the box and never sends.
  const draftCard = !compact && refundAction ? (
    <RefundAction
      threadId={threadId}
      refund={refundAction}
      onFilled={(text, draftId) => {
        setBody(text);
        setUsedDraftId(draftId);
        setTimeout(() => taRef.current?.focus(), 0);
      }}
    />
  ) : null;

  // ---------------- render: Player Chats 2.0 ----------------
  if (variant === "v2") {
    const pill = windowPill(channel, windowExpired ? 0 : windowClosesInMs ?? null);
    const templates = Object.values(WHATSAPP_TEMPLATES);
    const chip = "inline-flex h-[26px] items-center gap-1.5 rounded-[8px] bg-[#f3f3ef] px-[10px] text-[12px] font-medium text-[#13241d] transition hover:bg-[#e9ebe4] disabled:cursor-not-allowed disabled:opacity-45";
    return (
      <div
        data-testid="crm-composer-v2"
        className="relative flex flex-col gap-[10px] border-t border-[#e3e3db] bg-white px-4 pb-[calc(16px+var(--sab))] pt-3 min-[900px]:px-6"
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {dragActive && canSendMedia && (
          <div className="pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-[12px] border-2 border-dashed border-[#2cdb87] bg-white/95 text-sm font-medium text-[#0e3b2c]">
            Drop file here
          </div>
        )}
        {!windowExpired && draftCard}
        {aboveBox}

        {windowExpired ? (
          // FRAME 3: the box becomes a template picker. The approved template is the one path past a
          // closed window; Send template opens the existing modal to fill its variables and send.
          <div data-testid="crm-window-expired" className="flex flex-col gap-[10px] rounded-[12px] border border-[#e3e3db] bg-white px-4 py-[14px]">
            <div className="flex items-center gap-[10px] rounded-[10px] bg-[#fff4d6] px-3 py-[10px] text-[13px] text-[#5c3d00]">
              <Clock aria-hidden className="h-4 w-4 shrink-0" strokeWidth={1.8} />
              <span data-testid="crm-window-expired-text">{closedWindowText(customerName, latestInboundAt ?? null, Date.now())}</span>
            </div>
            {isWhatsApp ? (
              <div className="flex flex-wrap items-center gap-[10px]">
                <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-[10px] border border-[#cfd6d2] px-3 py-[9px] text-[13px] text-[#13241d]">
                  <LayoutTemplate aria-hidden className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                  <select data-testid="crm-template-select" aria-label="Approved template" className="min-w-0 flex-1 bg-transparent outline-none">
                    {templates.map((t) => (
                      <option key={t.name} value={t.name}>Template: {t.label}</option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  data-testid="crm-send-template"
                  onClick={() => (compact && onOpenInFullPane ? onOpenInFullPane() : setTemplateSendOpen(true))}
                  disabled={!appUserId}
                  className="rounded-[8px] bg-[#2cdb87] px-[14px] py-[9px] text-[13px] font-semibold text-[#0e3b2c] disabled:opacity-40"
                >
                  Send template
                </button>
              </div>
            ) : null}
            {/* Give credit and Cancel spot don't depend on the window, so they stay. */}
            {quickActions && <div className="flex flex-wrap items-center gap-2" data-testid="crm-qa-closed">{quickActions}</div>}
          </div>
        ) : file && kind ? (
          <MediaPreview
            file={file}
            previewUrl={previewUrl}
            kind={kind}
            caption={caption}
            sending={sending}
            error={error}
            originalSize={originalSize}
            onCaptionChange={setCaption}
            onCancel={cancelMedia}
            onSend={() => void submitMedia()}
            onPaste={onPaste}
          />
        ) : (
          <div className="flex flex-col gap-[10px] rounded-[12px] border border-[#cfd6d2] px-[14px] pb-[10px] pt-3 focus-within:border-[#0e3b2c]">
            <textarea
              ref={taRef}
              data-testid="crm-composer"
              value={body}
              rows={2}
              disabled={disabled}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              placeholder={
                !appUserId || !canSendMessages ? placeholder
                  : `Reply to ${customerName.trim() || "the player"}… Enter sends, Shift+Enter is a new line.`
              }
              // 16px below 900px: iOS zooms into any input under 16px.
              className="block w-full resize-none border-0 bg-transparent p-0 text-base text-[#13241d] outline-none placeholder:text-[#9aa39f] disabled:text-[#9aa39f] min-[900px]:text-[14px]"
              style={{ minHeight: 44, maxHeight: 240 }}
            />
            <div className="flex flex-wrap items-center gap-2">
              {quickActions}
              <span className="relative">
                <button type="button" data-testid="crm-qa-template" onClick={() => setTemplatesOpen((o) => !o)} aria-pressed={templatesOpen}
                  disabled={sending || !appUserId} className={chip} title="Saved replies">
                  <MessageSquareText aria-hidden className="h-3.5 w-3.5" strokeWidth={1.8} /> <span className="max-[519px]:sr-only">Template</span>
                </button>
                <TemplatesPicker
                  threadId={threadId}
                  open={templatesOpen}
                  onClose={() => setTemplatesOpen(false)}
                  canSendMedia={canSendMedia}
                  showImageGate={!canSendMedia}
                  onPickText={(text) => {
                    setBody(text);
                    setTimeout(() => taRef.current?.focus(), 0);
                  }}
                  onPickImage={(picked, captionText) => {
                    void (async () => {
                      await onFileSelected(picked);
                      setCaption(captionText);
                    })();
                  }}
                />
              </span>
              <button type="button" data-testid="crm-qa-attach" onClick={openFilePicker} disabled={sending || !appUserId || !canSendMedia}
                className={chip}
                title={canSendMedia ? "Attach a photo, video, audio or document" : "Attachments go out on WhatsApp only, inside the 24-hour window"}>
                <Paperclip aria-hidden className="h-3.5 w-3.5" strokeWidth={1.8} /> <span className="max-[519px]:sr-only">Attach</span>
              </button>
              <span className="ml-auto flex items-center gap-2">
              {beforeSend}
              {pill && (
                <span data-testid="crm-window-pill" data-open={pill.open ? 1 : 0}
                  className="rounded-full bg-[#e3f7ed] px-2 py-[3px] text-[11px] font-semibold text-[#0e3b2c]">{pill.text}</span>
              )}
              <button
                type="button"
                data-testid="crm-send"
                onClick={() => void submitText()}
                disabled={sending || !body.trim() || !appUserId || !canSendMessages || windowExpired}
                aria-label={sending ? "Sending message" : "Send message"}
                className="inline-flex items-center gap-1.5 rounded-[8px] bg-[#2cdb87] px-[14px] py-[7px] text-[13px] font-semibold text-[#0e3b2c] transition hover:brightness-95 disabled:opacity-40"
              >
                {sending ? "Sending…" : "Send"}
                <ArrowRight aria-hidden className="h-3.5 w-3.5" strokeWidth={2.2} />
              </button>
              </span>
            </div>
            {(channel === "sms" && body.length > 0) || error ? (
              <div className="text-[11px] text-[#7c8782]">
                {channel === "sms" && body.length > 0 && (
                  <span>{body.length} chars · {budget.encoding === "gsm7" ? "GSM-7 (160/seg)" : "UCS-2 (70/seg)"} · {budget.segments} seg{budget.segments === 1 ? "" : "s"}</span>
                )}
                {error && <span className="ml-2 text-coral-hover" data-testid="crm-send-error">{error}</span>}
              </div>
            ) : null}
          </div>
        )}

        <input ref={fileInputRef} type="file" accept={COMPOSER_ACCEPT_ATTR} hidden onChange={onFilePicked} />
        {isWhatsApp && (
          <TemplateSendModal
            open={templateSendOpen}
            onClose={() => setTemplateSendOpen(false)}
            threadId={threadId}
            initialCustomerName={customerName}
            onSent={onSent}
          />
        )}
      </div>
    );
  }

  // ---------------- render ----------------
  return (
    <div
      className={
        compact
          ? "relative border-t border-cream-line bg-cream px-2 py-2"
          : "relative border-t border-cream-line bg-cream px-3 py-3 pb-[calc(0.75rem+var(--sab))] sm:px-4"
      }
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragActive && canSendMedia && (
        <div className="pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-md border-2 border-dashed border-deep-green/40 bg-cream-soft/95 text-sm font-medium text-deep-green">
          Drop file here
        </div>
      )}

      {windowExpired ? (
        <div data-testid="crm-window-expired" className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-cream-line bg-cream-soft px-2 py-1.5 text-[11px] text-deep-green/65">
          <span>
            <span aria-hidden className="mr-1">
              ⓘ
            </span>
            WhatsApp session expired — reply is closed until the player messages. The one way past a
            closed window is to send an approved template (/send-template).
          </span>
          {compact && onOpenInFullPane ? (
            // In the dock the template send lives in the full pane — this is plainly a LINK there,
            // not a control that appears to send from the dock (never-ship-a-dead-control).
            <button
              type="button"
              data-testid="crm-send-template"
              onClick={onOpenInFullPane}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-deep-green px-3 py-1 text-[11px] font-bold text-cream transition hover:bg-deep-green-soft"
            >
              <LayoutTemplate aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />
              Send a template in Player Chats
            </button>
          ) : (
            <button
              type="button"
              data-testid="crm-send-template"
              onClick={() => setTemplateSendOpen(true)}
              disabled={!appUserId}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-deep-green px-3 py-1 text-[11px] font-bold text-cream transition hover:bg-deep-green-soft disabled:opacity-40"
            >
              <LayoutTemplate aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />
              Send template
            </button>
          )}
        </div>
      ) : windowClosesInMs != null && windowClosesInMs > 0 && windowClosesInMs < WINDOW_SOON_MS ? (
        <div data-testid="crm-window-soon" className="mb-2 rounded-md border border-amber-300/50 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-800">
          <span aria-hidden className="mr-1">⏳</span>
          WhatsApp window closes in <strong data-testid="crm-window-soon-time">{fmtRemaining(windowClosesInMs)}</strong> — reply now, or the player must message first to reopen it.
        </div>
      ) : null}

      {draftCard}

      {file && kind ? (
        <MediaPreview
          file={file}
          previewUrl={previewUrl}
          kind={kind}
          caption={caption}
          sending={sending}
          error={error}
          originalSize={originalSize}
          onCaptionChange={setCaption}
          onCancel={cancelMedia}
          onSend={() => void submitMedia()}
          onPaste={onPaste}
        />
      ) : (
        <>
          <div className="flex items-end gap-2">
            {canSendMedia && (
              <button
                type="button"
                onClick={openFilePicker}
                aria-label="Attach file"
                disabled={sending || !appUserId}
                style={{ touchAction: "manipulation" }}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-deep-green/70 transition hover:bg-cream-soft hover:text-deep-green disabled:opacity-40"
              >
                <Paperclip aria-hidden className="h-5 w-5" strokeWidth={1.75} />
              </button>
            )}
            {!compact && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setTemplatesOpen((o) => !o)}
                aria-label="Open templates"
                aria-pressed={templatesOpen}
                disabled={sending || !appUserId}
                style={{ touchAction: "manipulation" }}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-deep-green/70 transition hover:bg-cream-soft hover:text-deep-green disabled:opacity-40"
              >
                <MessageSquareText
                  aria-hidden
                  className="h-5 w-5"
                  strokeWidth={1.75}
                />
              </button>
              <TemplatesPicker
                threadId={threadId}
                open={templatesOpen}
                onClose={() => setTemplatesOpen(false)}
                canSendMedia={canSendMedia}
                showImageGate={!canSendMedia}
                onPickText={(text) => {
                  setBody(text);
                  // Focus textarea after a tick so the value settles
                  // before caret placement.
                  setTimeout(() => taRef.current?.focus(), 0);
                }}
                onPickImage={(picked, captionText) => {
                  void (async () => {
                    await onFileSelected(picked);
                    setCaption(captionText);
                  })();
                }}
              />
            </div>
            )}
            {!compact && isWhatsApp && (
              <button
                type="button"
                onClick={() => setTemplateSendOpen(true)}
                aria-label="Send WhatsApp template"
                title="Send an approved WhatsApp template"
                disabled={sending || !appUserId}
                style={{ touchAction: "manipulation" }}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-deep-green/70 transition hover:bg-cream-soft hover:text-deep-green disabled:opacity-40"
              >
                <LayoutTemplate
                  aria-hidden
                  className="h-5 w-5"
                  strokeWidth={1.75}
                />
              </button>
            )}
            <textarea
              ref={taRef}
              data-testid="crm-composer"
              value={body}
              // A textarea's default is rows=2, so "auto" height measures TWO empty lines — which
              // is why the floor above only got the dock from 80px to 64px and not to one line.
              rows={compact ? 1 : 2}
              disabled={disabled}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              placeholder={placeholder}
              // text-base (16px) instead of text-sm (14px). iOS Safari
              // auto-zooms on focus when an input's font-size is below
              // 16px; staying at or above 16px prevents the zoom + the
              // stale-viewport bug that pinned the bottom nav mid-screen.
              className="block flex-1 resize-none rounded-2xl border border-cream-line bg-white px-3 py-2 text-base text-deep-green placeholder:text-deep-green/40 focus:border-deep-green focus:outline-none disabled:bg-cream-soft disabled:text-deep-green/40"
              style={{ minHeight: 44, maxHeight: 240 }}
            />
            <button
              type="button"
              data-testid="crm-send"
              onClick={() => void submitText()}
              disabled={
                sending || !body.trim() || !appUserId || !canSendMessages || windowExpired
              }
              aria-label={sendLabel ?? (sending ? "Sending message" : "Send message")}
              className={
                sendLabel
                  ? "flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-full bg-mint px-3 text-xs font-bold text-deep-green shadow-sm transition hover:bg-mint-hover disabled:opacity-40"
                  : "flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-mint text-deep-green shadow-sm transition hover:bg-mint-hover disabled:opacity-40"
              }
            >
              <ArrowUp aria-hidden className="h-5 w-5 shrink-0" strokeWidth={2.5} />
              {sendLabel && <span className="truncate">{sending ? "Sending…" : sendLabel}</span>}
            </button>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[10px] text-deep-green/55">
            <div>
              <span className="font-medium text-deep-green/75">
                {body.length}
              </span>{" "}
              chars
              {channel === "sms" && (
                <>
                  {" · "}
                  {budget.encoding === "gsm7"
                    ? "GSM-7 (160/seg)"
                    : "UCS-2 (70/seg)"}
                  {" · "}
                  <span className="font-medium text-deep-green/75">
                    {budget.segments}
                  </span>{" "}
                  seg{budget.segments === 1 ? "" : "s"}
                </>
              )}
              {error && <span className="ml-2 text-coral-hover">{error}</span>}
            </div>
            <div className="text-[10px] text-deep-green/40">
              {channel === "whatsapp" ? "WhatsApp" : "SMS"}
            </div>
          </div>
        </>
      )}

      {/* Hidden file picker — broad accept covers image/video/audio
          and the common document MIMEs. The classifier is still the
          source of truth; the accept attribute is just a UX hint. */}
      <input
        ref={fileInputRef}
        type="file"
        accept={COMPOSER_ACCEPT_ATTR}
        hidden
        onChange={onFilePicked}
      />

      {!compact && isWhatsApp && (
        <TemplateSendModal
          open={templateSendOpen}
          onClose={() => setTemplateSendOpen(false)}
          threadId={threadId}
          initialCustomerName={customerName}
          onSent={onSent}
        />
      )}
    </div>
  );
}

// Media-mode preview panel. Replaces the textarea row while a file
// is selected. Caption shown for image/video/document; hidden for
// audio per Meta spec. Image preview is a thumbnail; video preview
// is an inline player; audio + document show a file-icon card.
function MediaPreview({
  file,
  previewUrl,
  kind,
  caption,
  sending,
  error,
  originalSize,
  onCaptionChange,
  onCancel,
  onSend,
  onPaste,
}: {
  file: File;
  previewUrl: string | null;
  kind: OutboundMediaKind;
  caption: string;
  sending: boolean;
  error: string | null;
  originalSize: number | null;
  onCaptionChange: (s: string) => void;
  onCancel: () => void;
  onSend: () => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
}) {
  const showCaption = kind !== "audio";

  return (
    <div className="relative rounded-md border border-cream-line bg-white p-3">
      <button
        type="button"
        onClick={onCancel}
        disabled={sending}
        aria-label="Remove file"
        style={{ touchAction: "manipulation" }}
        className="absolute right-1 top-1 flex h-9 w-9 items-center justify-center rounded-full text-deep-green/60 transition hover:bg-cream-soft hover:text-deep-green disabled:opacity-40"
      >
        <X aria-hidden className="h-4 w-4" strokeWidth={2} />
      </button>

      <div className="flex gap-3 pr-9">
        <PreviewThumb kind={kind} previewUrl={previewUrl} />
        <div className="min-w-0 flex-1 pt-1">
          <div className="truncate text-xs font-medium text-deep-green">
            {file.name || "attachment"}
          </div>
          <div className="text-[10px] text-deep-green/55">
            {formatBytes(file.size)} ·{" "}
            {kind === "image"
              ? "Image"
              : kind === "video"
                ? "Video"
                : kind === "audio"
                  ? "Audio file"
                  : "Document"}
          </div>
          {originalSize !== null && (
            <div className="text-[10px] text-deep-green/45">
              compressed from {formatBytes(originalSize)} to{" "}
              {formatBytes(file.size)}
            </div>
          )}
        </div>
      </div>

      {showCaption && (
        <textarea
          value={caption}
          disabled={sending}
          onChange={(e) => onCaptionChange(e.target.value)}
          onPaste={onPaste}
          placeholder="Add a caption (optional)"
          maxLength={CAPTION_MAX}
          // text-base for the same iOS auto-zoom reason as the text-mode
          // textarea above.
          className="mt-2 block w-full resize-none rounded-2xl border border-cream-line bg-white px-3 py-2 text-base text-deep-green placeholder:text-deep-green/40 focus:border-deep-green focus:outline-none disabled:bg-cream-soft disabled:text-deep-green/40"
          style={{ minHeight: 44, maxHeight: 120 }}
        />
      )}

      {error && (
        <div className="mt-2 text-[11px] text-coral-hover">{error}</div>
      )}

      <div className="mt-2 flex items-center justify-between text-[10px] text-deep-green/55">
        {showCaption ? (
          <span>
            <span className="font-medium text-deep-green/75">
              {caption.length}
            </span>{" "}
            / {CAPTION_MAX} chars
          </span>
        ) : (
          <span className="italic text-deep-green/45">
            No caption — WhatsApp does not support captions on audio.
          </span>
        )}
        <button
          type="button"
          onClick={onSend}
          disabled={sending}
          style={{ touchAction: "manipulation" }}
          className="inline-flex h-11 items-center justify-center gap-1.5 rounded-full bg-mint px-4 text-sm font-medium text-deep-green shadow-sm transition hover:bg-mint-hover disabled:opacity-40"
        >
          <ArrowUp aria-hidden className="h-4 w-4" strokeWidth={2.5} />
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
    </div>
  );
}

// Kind-aware preview thumbnail. Image and video render the actual
// pixels via the object URL; audio and document show a fixed-size
// icon card so the operator can see what they're about to send
// without paying preview-load cost.
function PreviewThumb({
  kind,
  previewUrl,
}: {
  kind: OutboundMediaKind;
  previewUrl: string | null;
}) {
  if (kind === "image" && previewUrl) {
    return (
      /* eslint-disable-next-line @next/next/no-img-element */
      <img
        src={previewUrl}
        alt="Attachment preview"
        className="h-20 w-20 shrink-0 rounded object-cover"
      />
    );
  }
  if (kind === "video" && previewUrl) {
    return (
      <video
        src={previewUrl}
        controls
        preload="metadata"
        className="h-20 w-32 shrink-0 rounded bg-black object-contain"
      />
    );
  }
  if (kind === "audio") {
    return (
      <div className="flex h-20 w-20 shrink-0 items-center justify-center rounded bg-cream-soft text-deep-green/70">
        <Music aria-hidden className="h-8 w-8" strokeWidth={1.5} />
      </div>
    );
  }
  // document
  return (
    <div className="flex h-20 w-20 shrink-0 items-center justify-center rounded bg-cream-soft text-deep-green/70">
      <FileText aria-hidden className="h-8 w-8" strokeWidth={1.5} />
    </div>
  );
}
