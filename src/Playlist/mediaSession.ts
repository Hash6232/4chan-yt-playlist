import { printWarning } from "../utils";
import type { Video } from "../types";

// Bridges the playlist to the OS media controls (MPRIS, the Windows media
// overlay, macOS Now Playing, media keys).
//
// The browser exposes one frame's Media Session to the OS, and by default it's
// the YouTube iframe's, which knows nothing about the playlist: previous/next
// stay greyed out. The page takes the session over by playing an inaudible
// looping clip of its own, kept in step with the YouTube player:
//
// - Chromium routes to a frame with a media player of its own, so the clip
//   alone is enough.
// - Firefox routes to the frame whose media most recently became audible
//   (measured: above -72 dBFS). The clip is a constant DC offset at -66 dBFS:
//   audible to Firefox, silent to people. YouTube's frame re-wins whenever its
//   sound comes back, so every 2 s a second clip is started and the first one
//   stopped 500 ms later, re-claiming the session without ever going quiet.
//   The same swap is done once more when playback stops, before going quiet:
//   Firefox never drops the iframe's session, and if it's the active one when
//   the page is left, the OS keeps showing the last track for good. The
//   page's own session is torn down with the page, taking the entry with it.

export interface MediaSessionSource {
    currentTrack(): Video | undefined;
    // Title and channel as the player knows them, used until oEmbed answers.
    videoData(): { title?: string; author?: string };
    isPlaying(): boolean;
    isLoading(): boolean;
    hasPrev(): boolean;
    hasNext(): boolean;
    resume(): void;
    pause(): void;
    prev(): void;
    next(): void;
    currentTime(): number;
    duration(): number;
    seekTo(seconds: number): void;
}

type Action = Extract<
    MediaSessionAction,
    | "play"
    | "pause"
    | "previoustrack"
    | "nexttrack"
    | "seekto"
    | "seekbackward"
    | "seekforward"
>;

const SETTING_KEY = "OS Media Controls";
const ALBUM = "Thread playlist";
const RECLAIM_INTERVAL = 2000;
const RECLAIM_OVERLAP = 500;
const POSITION_INTERVAL = 1000;

// 10 s, 8 kHz, 16-bit mono, every sample 16 (≈ -66 dBFS DC). 10 s because
// Chromium leaves media under 5 s out of the session (Firefox: under 3 s).
function silentWavUrl() {
    const rate = 8000;
    const samples = rate * 10;
    const buf = new ArrayBuffer(44 + samples * 2);
    const v = new DataView(buf);
    const str = (at: number, s: string) =>
        [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));

    str(0, "RIFF");
    v.setUint32(4, 36 + samples * 2, true);
    str(8, "WAVEfmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, "data");
    v.setUint32(40, samples * 2, true);
    new Int16Array(buf, 44).fill(16);

    return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

class MediaSessionBridge {
    private readonly ms =
        "mediaSession" in navigator ? navigator.mediaSession : null;
    private readonly reclaimEnabled = /\bFirefox\//.test(navigator.userAgent);

    private source: MediaSessionSource;
    private enabled: boolean;
    private menuCommand: string | undefined;

    private silence: HTMLAudioElement | null = null;
    private spare: HTMLAudioElement | null = null;
    private url = "";
    private swapping = false;
    private reclaimTimer = 0;
    private positionTimer = 0;

    private metaKey = "";
    private handlersOn = new Map<Action, boolean>();
    private posSent: {
        d: number;
        p: number;
        playing: boolean;
        at: number;
    } | null = null;

    private readonly handlers: Record<Action, MediaSessionActionHandler> = {
        play: () => {
            if (!this.source.isPlaying()) this.source.resume();
        },
        pause: () => {
            if (this.source.isPlaying() || this.source.isLoading())
                this.source.pause();
        },
        previoustrack: () => this.source.prev(),
        nexttrack: () => this.source.next(),
        seekto: (d) => this.source.seekTo(this.clamp(d.seekTime ?? 0)),
        seekbackward: (d) =>
            this.source.seekTo(
                this.clamp(this.source.currentTime() - (d.seekOffset || 10)),
            ),
        seekforward: (d) =>
            this.source.seekTo(
                this.clamp(this.source.currentTime() + (d.seekOffset || 10)),
            ),
    };

    constructor(source: MediaSessionSource) {
        this.source = source;
        this.enabled = GM_getValue<boolean>(SETTING_KEY, true) !== false;
        this.registerMenuCommand();
    }

    // Call on every state change: play/pause/buffering/ended, track change,
    // title/channel known, loop toggled, playlist updated.
    sync() {
        const ms = this.ms;
        if (!ms || !this.enabled) return;

        const track = this.source.currentTrack();
        const playing = this.source.isPlaying();
        const running = this.isRunning();

        // Create the clips on first playback, which follows a click on the page
        // (the playlist shortcut), so autoplay rules let them play.
        if (!this.silence && !(playing && track)) return;
        if (!this.silence || !this.spare) {
            this.url = silentWavUrl();
            [this.silence, this.spare] = [0, 1].map(() => {
                const a = new Audio(this.url);
                a.loop = true;
                a.preload = "auto";
                return a;
            });
        }

        if (running && this.silence.paused) {
            this.silence
                .play()
                .catch((e) =>
                    printWarning(`media session: silent clip refused: ${e}`),
                );
        } else if (!running && this.reclaimEnabled && !this.silence.paused) {
            // Firefox: take the session back one last time, then go quiet.
            // swap() pauses the clips once it's done.
            if (!this.swapping) this.swap();
        } else if (!running) {
            this.silence.pause();
            this.spare.pause();
        }

        if (this.reclaimEnabled && running && !this.reclaimTimer) {
            this.reclaimTimer = window.setInterval(this.swap, RECLAIM_INTERVAL);
        } else if (!running && this.reclaimTimer) {
            clearInterval(this.reclaimTimer);
            this.reclaimTimer = 0;
        }

        // The IFrame API has no time-update event: poll while playing, to catch
        // seeks made in YouTube's own UI and stalls.
        if (running && !this.positionTimer) {
            this.positionTimer = window.setInterval(
                this.syncPosition,
                POSITION_INTERVAL,
            );
        } else if (!running && this.positionTimer) {
            clearInterval(this.positionTimer);
            this.positionTimer = 0;
        }

        const info = track ? this.source.videoData() : {};
        const title = track ? track.title || info.title || track.id : "";
        const author = track ? track.author || info.author || "" : "";
        const key = track ? `${track.id}\n${title}\n${author}` : "";
        if (key !== this.metaKey) {
            this.metaKey = key;
            ms.metadata = track
                ? new MediaMetadata({
                      title,
                      artist: author,
                      album: ALBUM,
                      artwork: [
                          {
                              src: `https://i.ytimg.com/vi/${track.id}/mqdefault.jpg`,
                              sizes: "320x180",
                              type: "image/jpeg",
                          },
                          {
                              src: `https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`,
                              sizes: "480x360",
                              type: "image/jpeg",
                          },
                      ],
                  })
                : null;
        }
        ms.playbackState = running ? "playing" : "paused";

        // Mirror the dialog: no handler = greyed-out OS button.
        this.setHandler("play", this.handlers.play);
        this.setHandler("pause", this.handlers.pause);
        this.setHandler(
            "previoustrack",
            track && this.source.hasPrev() ? this.handlers.previoustrack : null,
        );
        this.setHandler(
            "nexttrack",
            track && this.source.hasNext() ? this.handlers.nexttrack : null,
        );
        const seekable = this.source.duration() > 0;
        for (const a of ["seekto", "seekbackward", "seekforward"] as const) {
            this.setHandler(a, seekable ? this.handlers[a] : null);
        }

        this.syncPosition();
    }

    // Between videos the player reports nothing or "unstarted": keep the clip
    // running, so the controls don't flick to paused and back.
    private isRunning() {
        return (
            this.source.isPlaying() ||
            (this.source.isLoading() && !!this.silence && !this.silence.paused)
        );
    }

    // The browser extrapolates while playing, so only a jump (seek, stall, new
    // track) or a play/pause change needs sending.
    private syncPosition = () => {
        const ms = this.ms;
        if (!ms || !this.silence) return;

        const d = this.source.duration();
        const p = Math.min(this.source.currentTime(), d);
        const playing = this.source.isPlaying();

        if (!(d > 0)) {
            if (this.posSent) {
                try {
                    ms.setPositionState();
                } catch {}
                this.posSent = null;
            }
            return;
        }

        const sent = this.posSent;
        if (sent && sent.d === d && sent.playing === playing) {
            const expected =
                sent.p + (playing ? (performance.now() - sent.at) / 1e3 : 0);
            if (Math.abs(expected - p) < 1.5) return;
        }

        try {
            ms.setPositionState({ duration: d, position: p, playbackRate: 1 });
            this.posSent = { d, p, playing, at: performance.now() };
        } catch {
            this.posSent = null;
        }
    };

    // Firefox: start the spare, then stop the old one, so the page never goes
    // quiet. If playback stopped meanwhile, stop the new one too.
    private swap = () => {
        const from = this.silence;
        const to = this.spare;
        if (!from || !to || from.paused || this.swapping) return;

        this.swapping = true;
        to.currentTime = 0;
        to.play().then(
            () =>
                setTimeout(() => {
                    this.swapping = false;
                    if (this.silence !== from) return; // torn down meanwhile
                    if (from.paused) return to.pause(); // paused meanwhile
                    from.pause();
                    this.silence = to;
                    this.spare = from;
                    if (!this.isRunning()) to.pause();
                }, RECLAIM_OVERLAP),
            () => {
                this.swapping = false;
                if (!this.isRunning()) from.pause();
            },
        );
    };

    private clear() {
        const ms = this.ms;
        if (!ms) return;

        clearInterval(this.reclaimTimer);
        clearInterval(this.positionTimer);
        this.reclaimTimer = this.positionTimer = 0;

        for (const a of [this.silence, this.spare]) {
            a?.pause();
            a?.removeAttribute("src");
            a?.load();
        }
        this.silence = this.spare = null;
        if (this.url) URL.revokeObjectURL(this.url);
        this.url = "";

        for (const a of Object.keys(this.handlers) as Action[])
            this.setHandler(a, null);
        this.handlersOn = new Map();

        try {
            ms.metadata = null;
            ms.playbackState = "none";
            ms.setPositionState();
        } catch {}
        this.metaKey = "";
        this.posSent = null;
    }

    private setHandler(action: Action, fn: MediaSessionActionHandler | null) {
        const on = !!fn;
        if ((this.handlersOn.get(action) ?? false) === on) return;

        try {
            this.ms?.setActionHandler(action, fn);
        } catch {} // unsupported action: ignore
        this.handlersOn.set(action, on);
    }

    private clamp(t: number) {
        return Math.min(Math.max(0, t), this.source.duration());
    }

    // The clip shows up as an extra stream in the user's mixer: let them turn
    // the whole thing off from the userscript manager's menu.
    private registerMenuCommand() {
        if (!this.ms || typeof GM_registerMenuCommand !== "function") return;

        if (
            this.menuCommand !== undefined &&
            typeof GM_unregisterMenuCommand === "function"
        ) {
            GM_unregisterMenuCommand(this.menuCommand);
        }

        const caption = `OS media controls: ${this.enabled ? "on" : "off"}`;
        this.menuCommand = GM_registerMenuCommand(caption, this.toggleSetting);
    }

    private toggleSetting = () => {
        this.enabled = !this.enabled;
        GM_setValue(SETTING_KEY, this.enabled);

        if (this.enabled) this.sync();
        else this.clear();

        this.registerMenuCommand();
    };
}

export { MediaSessionBridge };
