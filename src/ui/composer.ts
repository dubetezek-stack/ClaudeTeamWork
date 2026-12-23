/* The chat input box: text, attachments, @file mentions and /commands.
   Self-contained; the panel mounts `element` and fills `controlsSlot`. */

import {
  MAX_ATTACHMENTS,
  formatBytes,
  readAttachment,
  type OutgoingAttachment,
} from "./attachments";

export interface SlashCommandDef {
  cmd: string;
  desc: string;
}

export interface ComposerPayload {
  text: string;
  attachments: OutgoingAttachment[];
}

/** `text` is the whole transcript so far, not the newest piece. */
export interface VoiceStatus {
  state: "idle" | "starting" | "listening" | "done" | "error";
  text: string;
  error?: string;
}

export type VoiceAction = "start" | "poll" | "stop" | "cancel";

export interface ComposerOptions {
  placeholder: string;
  slashCommands: SlashCommandDef[];
  /** Resolves false (or rejects) when the message was not accepted, so it returns to the box. */
  onSend: (payload: ComposerPayload) => Promise<boolean>;
  onStop: () => void;
  /** Called after the box text was replaced by `remainder`. */
  onSlashCommand: (cmd: string, remainder: string) => void;
  onCycleMode: () => void;
  searchFiles: (query: string) => Promise<string[]>;
  getWorkspacePath: () => string;
  onToast: (message: string) => void;
  voice: (action: VoiceAction) => Promise<VoiceStatus>;
}

/** A dictation in progress. The transcript replaces only what was dictated before. */
interface Dictation {
  /** Text of the box before and after the caret where dictation began. */
  before: string;
  after: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  stopping: boolean;
}

const VOICE_POLL_MS = 400;
/** Only one input may use the microphone. */
let listeningComposer: Composer | null = null;
/** One queue for both inputs: requests never overlap, and a late cancel cannot end a newer dictation. */
let voiceQueue: Promise<unknown> = Promise.resolve();

const MIN_TEXT_HEIGHT = 44;
const MAX_TEXT_HEIGHT = 220;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const SEARCH_DELAY_MS = 120;

/** An attachment chip. `attachment` is null while the file is being read. */
interface Chip {
  name: string;
  size: number;
  attachment: OutgoingAttachment | null;
}

interface PopupItem {
  label: string;
  detail: string;
  kind: "command" | "file";
  choose: () => void;
}

/** The '@word' being typed, as a range of the text. */
interface Mention {
  start: number;
  end: number;
  query: string;
}

const ICONS = {
  mic: ["M8 2a2 2 0 0 0-2 2v4a2 2 0 0 0 4 0V4a2 2 0 0 0-2-2Z", "M3.75 7.5a4.25 4.25 0 0 0 8.5 0", "M8 11.75V14"],
  plus: ["M8 3v10", "M3 8h10"],
  slash: ["M10 2.5 6 13.5"],
  at: [
    "M10.75 8a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 0 1 5.5 0Z",
    "M10.75 5.25v3.5a1.75 1.75 0 0 0 3.5 0V8a6.25 6.25 0 1 0-2.6 5.07",
  ],
  send: ["M8 13V3.5", "M3.75 7.5 8 3.25l4.25 4.25"],
  stop: ["M5 5h6v6H5z"],
  close: ["m4.5 4.5 7 7", "m11.5 4.5-7 7"],
  file: ["M9 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V6L9 2Z", "M9 2v4h4"],
};

let nextComposerId = 1;

export class Composer {
  public readonly element: HTMLElement;
  public readonly controlsSlot: HTMLElement;

  private readonly textarea: HTMLTextAreaElement;
  private readonly chipsEl: HTMLElement;
  private readonly popupEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly fileInput: HTMLInputElement;
  private readonly micBtn: HTMLButtonElement;
  private dictation: Dictation | null = null;
  /** The status line shows the caller's text again when dictation ends. */
  private statusText = "";

  private chips: Chip[] = [];
  private running = false;
  private sending = false;
  private pastedImages = 0;

  private popupItems: PopupItem[] = [];
  private popupIndex = 0;
  /** Start of the '@' or '/' word whose popup was closed with Escape; it stays closed for that word. */
  private dismissedAt: number | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private searchId = 0;
  private searchedQuery: string | null = null;

  private sentTexts: string[] = [];
  /** Earlier prompts, oldest first, from before this panel or other conversations. */
  private history: string[] = [];
  /** While recalling with the arrow keys. The list is fixed, so updates cannot move the position. */
  private recall: { texts: string[]; index: number } | null = null;

  constructor(private readonly options: ComposerOptions) {
    const id = `cc-cmp-${nextComposerId++}`;

    this.popupEl = div("cc-cmp-popup");
    this.popupEl.id = `${id}-popup`;
    this.popupEl.setAttribute("role", "listbox");
    this.popupEl.hidden = true;
    // Keep the caret in the text while clicking or scrolling the popup.
    this.popupEl.addEventListener("mousedown", (ev) => ev.preventDefault());

    this.chipsEl = div("cc-cmp-chips");
    this.chipsEl.setAttribute("role", "list");
    this.chipsEl.setAttribute("aria-label", "Attachments");
    this.chipsEl.hidden = true;

    this.textarea = document.createElement("textarea");
    this.textarea.className = "cc-cmp-textarea";
    this.textarea.rows = 1;
    this.textarea.placeholder = options.placeholder;
    this.textarea.setAttribute("aria-label", "Message to Claude");
    this.textarea.setAttribute("aria-autocomplete", "list");
    this.textarea.setAttribute("aria-controls", this.popupEl.id);

    this.fileInput = document.createElement("input");
    this.fileInput.type = "file";
    this.fileInput.multiple = true;
    this.fileInput.hidden = true;

    const attachBtn = iconButton("cc-cmp-tool", "plus", "Attach images, PDFs or text files");
    this.micBtn = iconButton("cc-cmp-tool cc-cmp-mic", "mic", "Dictate a message");
    this.micBtn.setAttribute("aria-pressed", "false");
    const slashBtn = iconButton("cc-cmp-tool", "slash", "Commands (/)");
    const mentionBtn = iconButton("cc-cmp-tool", "at", "Mention a file (@)");
    const tools = div("cc-cmp-tools");
    tools.append(attachBtn, this.micBtn, slashBtn, mentionBtn);

    this.controlsSlot = div("cc-cmp-controls");
    this.statusEl = div("cc-cmp-status");
    this.sendBtn = iconButton("cc-cmp-send", "send", "Send (Enter)");

    const footer = div("cc-cmp-footer");
    footer.append(tools, this.controlsSlot, this.statusEl, this.sendBtn);

    const box = div("cc-cmp-box");
    box.append(this.chipsEl, this.textarea, footer);

    const dropOverlay = div("cc-cmp-drop");
    dropOverlay.textContent = "Drop files to attach";
    dropOverlay.setAttribute("aria-hidden", "true");

    this.element = div("cc-cmp");
    this.element.append(this.popupEl, box, dropOverlay, this.fileInput);

    attachBtn.addEventListener("click", () => this.fileInput.click());
    this.micBtn.addEventListener("click", () => this.toggleDictation());
    // Escape also works with the focus on the mic button
    this.element.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || !this.dictation) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.cancelDictation();
    }, true);
    // Typing, pasting or dropping ends the dictation first, so nothing gets overwritten
    this.textarea.addEventListener("beforeinput", () => this.endDictation());
    this.textarea.addEventListener("compositionstart", () => this.endDictation());
    slashBtn.addEventListener("click", () => this.startSlashCommand());
    mentionBtn.addEventListener("click", () => this.startMention());
    this.sendBtn.addEventListener("click", (ev) => this.handleSendClick(ev));
    this.fileInput.addEventListener("change", () => {
      const files = [...(this.fileInput.files ?? [])];
      this.fileInput.value = ""; // so the same file can be picked again
      this.focus();
      void this.addFiles(files);
    });
    // A click on the empty parts of the box goes to the text.
    box.addEventListener("click", (ev) => {
      if (ev.target === box || ev.target === footer || ev.target === this.chipsEl) this.focus();
    });

    this.textarea.addEventListener("input", () => this.handleInput());
    this.textarea.addEventListener("keydown", (ev) => this.handleKeydown(ev));
    this.textarea.addEventListener("click", () => this.syncPopup());
    this.textarea.addEventListener("keyup", (ev) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) this.syncPopup();
    });
    this.textarea.addEventListener("blur", () => this.closePopup());
    this.textarea.addEventListener("paste", (ev) => this.handlePaste(ev));
    this.setUpDragAndDrop();

    // Line wrapping depends on the width, which changes when the panel is resized or shown.
    if (typeof ResizeObserver === "function") {
      let lastWidth = 0;
      new ResizeObserver(() => {
        const width = this.element.clientWidth;
        if (width === lastWidth) return;
        lastWidth = width;
        this.resizeText();
      }).observe(this.element);
    }

    this.updateSendButton();
  }

  /* ------------------------------------------------------------------------
     Public API
     ------------------------------------------------------------------------ */

  public getText(): string {
    return this.textarea.value;
  }

  public setText(text: string): void {
    this.recall = null;
    this.replaceText(text);
  }

  public setPlaceholder(text: string): void {
    this.textarea.placeholder = text;
  }

  /** Prompts the arrow keys can bring back besides those sent here, oldest first. */
  public setHistory(texts: string[]): void {
    this.history = texts.filter((text) => text !== "");
  }

  public focus(): void {
    this.textarea.focus();
  }

  /** Empties the box: text and attachments. */
  public clear(): void {
    this.chips = [];
    this.renderChips();
    this.setText("");
  }

  public setRunning(running: boolean): void {
    if (this.running === running) return;
    this.running = running;
    this.updateSendButton();
  }

  public setStatus(text: string): void {
    this.statusText = text;
    if (!this.dictation) this.showStatus(text);
  }

  private showStatus(text: string): void {
    if (this.statusEl.textContent === text) return;
    this.statusEl.textContent = text;
    this.statusEl.title = text;
  }

  /* ------------------------------------------------------------------------
     Dictation
     ------------------------------------------------------------------------ */

  /** Stops listening and keeps what was transcribed. */
  public endDictation(): void {
    const dictation = this.dictation;
    if (!dictation) return;
    this.closeDictation(dictation);
    // The box is about to be used, so the final transcript is not written into it
    voiceQueue = voiceQueue.then(() => this.options.voice("cancel")).catch(() => {});
  }

  private cancelDictation(): void {
    const dictation = this.dictation;
    if (!dictation) return;
    this.endDictation();
    this.textarea.value = dictation.before + dictation.after;
    this.textarea.setSelectionRange(dictation.before.length, dictation.before.length);
    this.handleInput();
    this.focus();
  }

  private toggleDictation(): void {
    const dictation = this.dictation;
    if (dictation) {
      if (dictation.stopping) return;
      dictation.stopping = true;
      clearTimeout(dictation.timer);
      this.requestVoice(dictation, "stop");
      this.focus();
      return;
    }
    listeningComposer?.endDictation();
    listeningComposer = this;

    const { value, selectionStart, selectionEnd } = this.textarea;
    const started: Dictation = {
      before: value.slice(0, selectionStart),
      after: value.slice(selectionEnd),
      timer: undefined,
      stopping: false,
    };
    this.dictation = started;
    this.closePopup();
    this.showListening("starting");
    this.focus();
    this.requestVoice(started, "start");
  }

  private requestVoice(dictation: Dictation, action: VoiceAction): void {
    voiceQueue = voiceQueue.then(async () => {
      if (this.dictation !== dictation) return;
      let status: VoiceStatus;
      try {
        status = await this.options.voice(action);
      } catch (err) {
        status = { state: "error", text: "", error: errorText(err, "") };
      }
      if (this.dictation !== dictation) return;
      this.applyVoiceStatus(dictation, status, action);
    });
  }

  private applyVoiceStatus(dictation: Dictation, status: VoiceStatus, action: VoiceAction): void {
    // A reply to an earlier request must not undo a stop that is already on its way
    if (dictation.stopping && action !== "stop") {
      if (status.state !== "error") return;
    }
    if (status.text) this.showTranscript(dictation, status.text);
    const over = status.state === "done" || status.state === "idle" || status.state === "error";
    if (over || action === "stop") {
      this.closeDictation(dictation);
      if (status.state === "error") {
        this.options.onToast(status.error || "Voice input is not available.");
      }
      return;
    }
    this.showListening(status.state === "listening" ? "listening" : "starting");
    dictation.timer = setTimeout(() => this.requestVoice(dictation, "poll"), VOICE_POLL_MS);
  }

  private showTranscript(dictation: Dictation, transcript: string): void {
    const { before, after } = dictation;
    const spoken = transcript.trim();
    const head = before + (spoken && /\S$/.test(before) ? " " : "") + spoken;
    const value = head + (spoken && /^\S/.test(after) ? " " : "") + after;
    if (this.textarea.value === value) return;
    this.textarea.value = value;
    this.textarea.setSelectionRange(head.length, head.length);
    this.recall = null;
    this.resizeText();
    this.updateSendButton();
    this.textarea.scrollTop = after ? this.textarea.scrollTop : this.textarea.scrollHeight;
  }

  private closeDictation(dictation: Dictation): void {
    clearTimeout(dictation.timer);
    this.dictation = null;
    if (listeningComposer === this) listeningComposer = null;
    this.showListening(null);
  }

  private showListening(state: "starting" | "listening" | null): void {
    const label = state ? "Stop dictation (Esc cancels)" : "Dictate a message";
    this.micBtn.title = label;
    this.micBtn.setAttribute("aria-label", label);
    this.micBtn.setAttribute("aria-pressed", String(state !== null));
    this.micBtn.classList.toggle("is-starting", state === "starting");
    this.micBtn.classList.toggle("is-listening", state === "listening");
    this.statusEl.setAttribute("role", "status");
    this.statusEl.classList.toggle("is-voice", state !== null);
    this.showStatus(
      state === "listening" ? "Listening…" : state === "starting" ? "Starting…" : this.statusText
    );
  }

  /** Reads the files and adds them as chips. Problems are reported with onToast. */
  public async addFiles(files: Iterable<File>): Promise<void> {
    const accepted: { chip: Chip; file: File }[] = [];
    for (const file of files) {
      if (this.chips.length >= MAX_ATTACHMENTS) {
        this.options.onToast(`You can attach up to ${MAX_ATTACHMENTS} files to a message.`);
        break;
      }
      const chip: Chip = { name: file.name || "file", size: file.size, attachment: null };
      this.chips.push(chip);
      accepted.push({ chip, file });
    }
    if (accepted.length === 0) return;
    this.renderChips();

    await Promise.all(
      accepted.map(async ({ chip, file }) => {
        try {
          const attachment = await readAttachment(file);
          if (!this.chips.includes(chip)) return; // removed while loading
          const total = this.readyAttachments().reduce((sum, a) => sum + a.size, attachment.size);
          if (total > MAX_TOTAL_BYTES) {
            throw new Error(
              `${chip.name} does not fit: attachments are limited to ${formatBytes(MAX_TOTAL_BYTES)} per message.`
            );
          }
          chip.attachment = attachment;
          chip.name = attachment.name;
          chip.size = attachment.size;
        } catch (err) {
          if (!this.chips.includes(chip)) return;
          this.chips = this.chips.filter((c) => c !== chip);
          this.options.onToast(errorText(err, `${chip.name} could not be attached.`));
        }
        this.renderChips();
      })
    );
  }

  /* ------------------------------------------------------------------------
     Sending
     ------------------------------------------------------------------------ */

  private isEmpty(): boolean {
    return this.textarea.value.trim() === "" && this.chips.length === 0;
  }

  private isLoading(): boolean {
    return this.chips.some((chip) => chip.attachment === null);
  }

  private readyAttachments(): OutgoingAttachment[] {
    return this.chips.flatMap((chip) => (chip.attachment ? [chip.attachment] : []));
  }

  private showsStop(): boolean {
    return this.running && this.isEmpty();
  }

  private handleSendClick(ev: MouseEvent): void {
    if (this.showsStop()) {
      // The second click of a double click on Send must not stop the turn it just started.
      if (ev.detail <= 1) this.options.onStop();
      return;
    }
    this.focus();
    void this.submit();
  }

  private async submit(): Promise<void> {
    this.endDictation();
    const text = this.textarea.value.trim();

    const command = /^(\/\S+)/.exec(text)?.[1].toLowerCase();
    const known = this.options.slashCommands.find((def) => def.cmd.toLowerCase() === command);
    if (known) {
      this.runSlashCommand(known);
      return;
    }

    if (this.sending || this.isEmpty()) return;
    if (this.isLoading()) {
      this.options.onToast("Still reading the attachments. Try again in a moment.");
      return;
    }

    const sentChips = this.chips;
    const attachments = this.readyAttachments();
    if (text && this.sentTexts[this.sentTexts.length - 1] !== text) this.sentTexts.push(text);

    this.sending = true;
    this.clear();

    let accepted = false;
    try {
      accepted = await this.options.onSend({ text, attachments });
    } catch (err) {
      this.options.onToast(errorText(err, "The message could not be sent."));
    }
    this.sending = false;

    if (!accepted) {
      if (this.isEmpty()) {
        this.chips = sentChips;
        this.renderChips();
        this.setText(text);
      } else {
        this.options.onToast(
          "Your previous message was not sent. Clear the box and press ↑ to get its text back."
        );
      }
    }
    this.updateSendButton();
  }

  private updateSendButton(): void {
    const stop = this.showsStop();
    const label = stop ? "Stop (Esc)" : "Send (Enter)";
    if (this.sendBtn.title !== label || !this.sendBtn.firstChild) {
      this.sendBtn.title = label;
      this.sendBtn.setAttribute("aria-label", label);
      this.sendBtn.replaceChildren(icon(stop ? "stop" : "send"));
    }
    this.sendBtn.classList.toggle("is-stop", stop);
    this.sendBtn.disabled = !stop && (this.sending || this.isEmpty() || this.isLoading());
  }

  /* ------------------------------------------------------------------------
     Text and keyboard
     ------------------------------------------------------------------------ */

  private handleInput(): void {
    this.recall = null;
    this.resizeText();
    this.updateSendButton();
    this.syncPopup();
  }

  private handleKeydown(ev: KeyboardEvent): void {
    // Enter and arrows belong to the input method while it composes (accents, Japanese...).
    if (ev.isComposing || ev.keyCode === 229) return;

    if (this.handlePopupKey(ev) || this.handleRecallKey(ev)) {
      ev.preventDefault();
      return;
    }
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      if (!ev.repeat) void this.submit();
    } else if (ev.key === "Tab" && ev.shiftKey) {
      ev.preventDefault();
      this.options.onCycleMode();
    } else if (ev.key === "Escape" && this.running) {
      ev.preventDefault();
      this.options.onStop();
    }
  }

  private handlePopupKey(ev: KeyboardEvent): boolean {
    if (this.popupEl.hidden || ev.shiftKey) return false;
    switch (ev.key) {
      case "ArrowDown":
        this.highlight(this.popupIndex + 1);
        return true;
      case "ArrowUp":
        this.highlight(this.popupIndex - 1);
        return true;
      case "Enter":
      case "Tab":
        this.popupItems[this.popupIndex].choose();
        return true;
      case "Escape":
        this.dismissedAt = this.findMention()?.start ?? 0;
        this.closePopup();
        return true;
      default:
        return false;
    }
  }

  /** ArrowUp and ArrowDown bring back texts sent earlier. */
  private handleRecallKey(ev: KeyboardEvent): boolean {
    if (ev.shiftKey || ev.altKey || ev.ctrlKey || ev.metaKey) return false;
    const { value, selectionStart, selectionEnd } = this.textarea;
    if (selectionStart !== selectionEnd) return false;

    if (ev.key === "ArrowUp") {
      const onFirstLine = !value.slice(0, selectionStart).includes("\n");
      if (value !== "" && !(this.recall && onFirstLine)) return false;
      const texts = this.recall?.texts ?? this.recallTexts();
      const index = (this.recall?.index ?? texts.length) - 1;
      if (index < 0) return false;
      this.recall = { texts, index };
      this.replaceText(texts[index]);
      return true;
    }
    if (ev.key === "ArrowDown" && this.recall) {
      if (value.slice(selectionStart).includes("\n")) return false;
      const { texts } = this.recall;
      const index = this.recall.index + 1;
      this.recall = index < texts.length ? { texts, index } : null;
      this.replaceText(texts[index] ?? "");
      return true;
    }
    return false;
  }

  /** History, then what was sent here, each text once at its latest position. */
  private recallTexts(): string[] {
    const latestFirst = [...this.history, ...this.sentTexts].reverse();
    return [...new Set(latestFirst)].reverse();
  }

  private replaceText(text: string): void {
    this.endDictation();
    this.textarea.value = text;
    this.textarea.setSelectionRange(text.length, text.length);
    this.dismissedAt = null;
    this.closePopup();
    this.resizeText();
    this.updateSendButton();
  }

  /** Replaces a range as if typed, so undo keeps working and 'input' fires. */
  private typeText(text: string, start: number, end: number): void {
    this.endDictation();
    this.focus();
    this.textarea.setSelectionRange(start, end);
    const typed =
      document.activeElement === this.textarea &&
      typeof document.execCommand === "function" &&
      document.execCommand("insertText", false, text);
    if (!typed) {
      this.textarea.setRangeText(text, start, end, "end");
      this.handleInput();
    }
  }

  /** Types at the caret, separated from the word before it. */
  private typeWord(text: string): void {
    const { value, selectionStart, selectionEnd } = this.textarea;
    const separator = /\S$/.test(value.slice(0, selectionStart)) ? " " : "";
    this.typeText(separator + text, selectionStart, selectionEnd);
  }

  private resizeText(): void {
    const style = this.textarea.style;
    // Hold the outer height while measuring, or the chat above would lose its scroll position.
    this.element.style.minHeight = `${this.element.offsetHeight}px`;
    style.height = "auto";
    const needed = this.textarea.scrollHeight;
    style.height = `${Math.min(MAX_TEXT_HEIGHT, Math.max(MIN_TEXT_HEIGHT, needed))}px`;
    style.overflowY = needed > MAX_TEXT_HEIGHT ? "auto" : "hidden";
    this.element.style.minHeight = "";
  }

  /* ------------------------------------------------------------------------
     Popup: '/' commands and '@' mentions
     ------------------------------------------------------------------------ */

  /** Opens, updates or closes the popup according to the word at the caret. */
  private syncPopup(): void {
    const mention = this.findMention();
    if (mention) {
      if (this.dismissedAt === mention.start) return;
      this.dismissedAt = null;
      this.searchMention(mention.query);
      return;
    }

    const commands = this.matchingCommands();
    if (commands.length === 0) {
      this.dismissedAt = null;
      this.closePopup();
      return;
    }
    this.cancelSearch();
    if (this.dismissedAt === 0) return;
    this.openPopup(
      "Commands",
      commands.map((def) => ({
        label: def.cmd,
        detail: def.desc,
        kind: "command",
        choose: () => this.runSlashCommand(def),
      }))
    );
  }

  private matchingCommands(): SlashCommandDef[] {
    const { value, selectionStart } = this.textarea;
    const word = /^\/\S*/.exec(value)?.[0].toLowerCase();
    if (word === undefined) return [];
    // While the caret is in the command itself, suggest; after it, only confirm an exact command.
    if (selectionStart <= word.length) {
      return this.options.slashCommands.filter((def) => def.cmd.toLowerCase().startsWith(word));
    }
    if (value.includes("\n")) return [];
    return this.options.slashCommands.filter((def) => def.cmd.toLowerCase() === word);
  }

  private runSlashCommand(def: SlashCommandDef): void {
    const remainder = this.textarea.value.trim().replace(/^\/\S*\s*/, "");
    this.focus();
    this.setText(remainder);
    this.options.onSlashCommand(def.cmd, remainder);
  }

  private startSlashCommand(): void {
    if (!this.textarea.value.startsWith("/")) {
      this.typeText(this.textarea.value.trim() ? "/ " : "/", 0, 0);
    }
    this.focus();
    const wordEnd = /^\/\S*/.exec(this.textarea.value)?.[0].length ?? 0;
    this.textarea.setSelectionRange(wordEnd, wordEnd);
    this.dismissedAt = null;
    this.syncPopup();
  }

  private findMention(): Mention | null {
    const { value, selectionStart, selectionEnd } = this.textarea;
    if (selectionStart !== selectionEnd) return null;
    const match = /(?:^|\s)(@(?:"([^"\n]*)|([^\s"]*)))$/.exec(value.slice(0, selectionStart));
    if (!match) return null;
    const rest = value.slice(selectionStart);
    const tail = match[2] !== undefined ? /^[^"\n]*"/.exec(rest) : /^\S*/.exec(rest);
    return {
      start: selectionStart - match[1].length,
      end: selectionStart + (tail?.[0].length ?? 0),
      query: match[2] ?? match[3],
    };
  }

  private searchMention(query: string): void {
    if (query === this.searchedQuery) return; // already shown or on its way
    this.cancelSearch();
    this.searchedQuery = query;
    const id = this.searchId;
    this.searchTimer = setTimeout(async () => {
      let paths: string[] = [];
      try {
        paths = await this.options.searchFiles(query);
      } catch {
        // Without results the text is still usable as typed.
      }
      if (id !== this.searchId) return;
      this.openPopup(
        "Files",
        paths.map((path) => {
          const slash = path.replace(/\/$/, "").lastIndexOf("/");
          return {
            label: path.slice(slash + 1),
            detail: slash > 0 ? path.slice(0, slash) : "",
            kind: "file",
            choose: () => this.insertMention(path),
          };
        })
      );
    }, SEARCH_DELAY_MS);
  }

  private cancelSearch(): void {
    clearTimeout(this.searchTimer);
    this.searchId++;
    this.searchedQuery = null;
  }

  private insertMention(path: string): void {
    const mention = this.findMention();
    if (!mention) {
      this.closePopup();
      return;
    }
    // Take over a space that already follows, instead of adding a second one.
    const end = this.textarea.value[mention.end] === " " ? mention.end + 1 : mention.end;
    this.typeText(formatMention(path), mention.start, end);
    this.closePopup();
  }

  private startMention(): void {
    this.focus();
    const mention = this.findMention();
    this.dismissedAt = null;
    if (mention) this.syncPopup();
    else this.typeWord("@");
  }

  private openPopup(label: string, items: PopupItem[]): void {
    if (items.length === 0) {
      this.hidePopup();
      return;
    }
    this.popupItems = items;
    this.popupEl.setAttribute("aria-label", label);
    this.popupEl.replaceChildren(
      ...items.map((item, index) => {
        const option = div(`cc-cmp-option is-${item.kind}`);
        option.id = `${this.popupEl.id}-${index}`;
        option.setAttribute("role", "option");
        option.title = item.detail ? `${item.label} — ${item.detail}` : item.label;
        option.append(span("cc-cmp-option-label", item.label), span("cc-cmp-option-detail", item.detail));
        option.addEventListener("click", () => item.choose());
        option.addEventListener("mousemove", () => {
          if (this.popupIndex !== index) this.highlight(index);
        });
        return option;
      })
    );
    this.popupEl.hidden = false;
    this.highlight(0);
  }

  private highlight(index: number): void {
    const count = this.popupItems.length;
    this.popupIndex = (index + count) % count;
    [...this.popupEl.children].forEach((option, i) => {
      const active = i === this.popupIndex;
      option.classList.toggle("is-active", active);
      option.setAttribute("aria-selected", String(active));
      if (active) {
        option.scrollIntoView?.({ block: "nearest" });
        this.textarea.setAttribute("aria-activedescendant", option.id);
      }
    });
  }

  private closePopup(): void {
    this.cancelSearch();
    this.hidePopup();
  }

  private hidePopup(): void {
    this.popupItems = [];
    this.popupEl.hidden = true;
    this.popupEl.replaceChildren();
    this.textarea.removeAttribute("aria-activedescendant");
  }

  /* ------------------------------------------------------------------------
     Attachments: chips, paste, drag and drop
     ------------------------------------------------------------------------ */

  private renderChips(): void {
    this.chipsEl.hidden = this.chips.length === 0;
    this.chipsEl.replaceChildren(...this.chips.map((chip) => this.createChip(chip)));
    this.updateSendButton();
  }

  private createChip(chip: Chip): HTMLElement {
    const el = div("cc-cmp-chip");
    el.setAttribute("role", "listitem");
    el.title = `${chip.name} (${formatBytes(chip.size)})`;

    const preview = chip.attachment?.previewDataUrl;
    if (!chip.attachment) {
      el.classList.add("is-loading");
      el.setAttribute("aria-busy", "true");
      el.append(div("cc-cmp-spinner"));
    } else if (preview) {
      el.classList.add("is-image");
      const image = document.createElement("img");
      image.src = preview;
      image.alt = chip.name;
      image.draggable = false;
      el.append(image);
    } else {
      el.append(icon("file"));
    }
    if (!preview) {
      el.append(span("cc-cmp-chip-name", chip.name), span("cc-cmp-chip-size", formatBytes(chip.size)));
    }

    const removeBtn = iconButton("cc-cmp-chip-remove", "close", `Remove ${chip.name}`);
    removeBtn.addEventListener("click", () => {
      this.chips = this.chips.filter((c) => c !== chip);
      this.renderChips();
      this.focus();
    });
    el.append(removeBtn);
    return el;
  }

  private handlePaste(ev: ClipboardEvent): void {
    const files = [...(ev.clipboardData?.files ?? [])];
    if (files.length === 0) return;

    // Office apps copy text together with a picture of it: the text is what the user wants.
    // Copying a file in the file manager also adds text, but only the file's name or path.
    const names = files.map((file) => file.name);
    const lines = (ev.clipboardData?.getData("text/plain") ?? "").split(/\r?\n/).filter((l) => l.trim());
    const onlyFileNames = lines.every((line) => names.includes(line.trim().split(/[\\/]/).pop()!));
    if (!onlyFileNames) return;

    ev.preventDefault();
    void this.addFiles(files.map((file) => this.namePastedImage(file)));
  }

  /** Screenshots arrive without a real name: browsers call them all 'image.png'. */
  private namePastedImage(file: File): File {
    const generic = /^(?:image\.(png|jpe?g|gif|webp))?$/i.exec(file.name);
    if (!generic || !file.type.startsWith("image/")) return file;
    const extension = generic[1] ?? file.type.slice("image/".length);
    return new File([file], `pasted-image-${++this.pastedImages}.${extension}`, { type: file.type });
  }

  private setUpDragAndDrop(): void {
    const accepts = (ev: DragEvent) =>
      (ev.dataTransfer?.types ?? []).some((type) =>
        ["Files", "application/vnd.code.uri-list", "text/uri-list"].includes(type)
      );
    const onDragOver = (ev: DragEvent) => {
      if (!accepts(ev)) return;
      ev.preventDefault();
      ev.dataTransfer!.dropEffect = "copy";
      this.element.classList.add("is-dragging");
    };
    this.element.addEventListener("dragenter", onDragOver);
    this.element.addEventListener("dragover", onDragOver);
    this.element.addEventListener("dragleave", (ev) => {
      if (!this.element.contains(ev.relatedTarget as Node | null)) {
        this.element.classList.remove("is-dragging");
      }
    });
    this.element.addEventListener("drop", (ev) => {
      this.element.classList.remove("is-dragging");
      if (!accepts(ev)) return;
      ev.preventDefault();
      this.focus();
      const data = ev.dataTransfer!;
      if (data.files.length > 0) {
        void this.addFiles([...data.files]);
        return;
      }
      this.dropUris(
        data.getData("application/vnd.code.uri-list") || data.getData("text/uri-list")
      );
    });
  }

  /** Files dragged from the editor's explorer come as URIs, and become mentions. */
  private dropUris(list: string): void {
    const uris = list.split(/\r?\n/).filter((line) => line && !line.startsWith("#"));
    const workspace = this.options.getWorkspacePath();
    let text = "";
    let outside = 0;
    for (const uri of uris) {
      if (/^https?:/i.test(uri)) {
        text += `${uri} `;
        continue;
      }
      const path = workspaceRelativePath(uri, workspace);
      if (path === null) outside++;
      else text += formatMention(path);
    }
    if (text) this.typeWord(text);
    if (outside > 0) {
      this.options.onToast("Only files inside the project folder can be mentioned this way.");
    }
  }
}

/* --------------------------------------------------------------------------
   Helpers
   -------------------------------------------------------------------------- */

function formatMention(path: string): string {
  return /\s/.test(path) ? `@"${path}" ` : `@${path} `;
}

/** Returns the path with '/' separators, or null for a URI that is not a file inside the workspace. */
function workspaceRelativePath(uri: string, workspacePath: string): string | null {
  let filePath: string;
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") return null;
    filePath = decodeURIComponent(url.pathname);
    if (url.hostname) filePath = `//${url.hostname}${filePath}`; // Windows network share
  } catch {
    return null;
  }

  const isWindows = /^(?:[a-z]:|[\\/]{2})/i.test(workspacePath);
  const normalize = (path: string) => {
    // macOS may spell accents differently in the URI and in the workspace path.
    const plain = path.normalize("NFC").replace(/\/+$/, "");
    if (!isWindows) return plain;
    return plain.replace(/\\/g, "/").replace(/^\/(?=[a-z]:)/i, "").replace(/\/+$/, "");
  };
  const comparable = (path: string) => (isWindows ? path.toLowerCase() : path);

  const file = normalize(filePath);
  const root = normalize(workspacePath);
  if (!workspacePath) return null;
  if (comparable(file) === comparable(root)) return "./";
  if (!comparable(file).startsWith(`${comparable(root)}/`)) return null;
  return file.slice(root.length + 1);
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function div(className: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = className;
  return el;
}

function span(className: string, text: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = text;
  return el;
}

function iconButton(className: string, name: keyof typeof ICONS, label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.append(icon(name));
  return button;
}

function icon(name: keyof typeof ICONS): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}
