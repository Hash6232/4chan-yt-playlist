import C from "../config";
import { printWarning } from "./debug";

type TrackHistory = { [key: string]: string };

// GM storage key, following the dialog-coordinate convention of prefixing the
// host: "4chan History" / "Warosu History".
const HISTORY_KEY = "History";

// localStorage key, written by v3.0.0 and earlier and now kept as a mirror of
// the GM copy. Must never be derived from HISTORY_KEY: renaming the GM key must not
// orphan the data stored here. Keeping the original name also means a
// downgrade to v3.0.0 still finds the history.
const LOCAL_HISTORY_KEY = "4chan-yt-playlist-history";

function historyStorageKey() {
    return (C.isFourchan ? "4chan" : "Warosu") + " " + HISTORY_KEY;
}

function parseHistory(raw: unknown): TrackHistory | null {
    if (!raw) return null;

    try {
        const parsed = JSON.parse(String(raw));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

        return parsed;
    } catch {
        return null;
    }
}

function readGMRaw(key: string): string | null {
    const stored = GM_getValue(key);

    // We only ever store JSON strings. Managers disagree on the sentinel for a
    // missing key (undefined vs null), so type-check instead of comparing.
    return typeof stored === "string" ? stored : null;
}

function readLocalRaw(): string | null {
    try {
        return localStorage.getItem(LOCAL_HISTORY_KEY);
    } catch {
        // localStorage can be disabled by the browser or by site settings.
        return null;
    }
}

// The localStorage copy is a mirror: failing to write it (quota exceeded,
// storage disabled) must never prevent the GM write.
function writeLocalRaw(raw: string) {
    try {
        localStorage.setItem(LOCAL_HISTORY_KEY, raw);
    } catch (err) {
        printWarning(`history: could not mirror to localStorage: ${err}`);
    }
}

// GM storage is the source of truth. localStorage is used to restore it when
// it is empty (first run after v3.0.0, a reinstalled script, a wiped manager
// store), and is otherwise brought in line with it.
function syncHistory(key: string): string | null {
    const gmRaw = readGMRaw(key);
    const localRaw = readLocalRaw();

    if (parseHistory(gmRaw)) {
        if (gmRaw !== localRaw) writeLocalRaw(gmRaw!);
        return gmRaw;
    }

    const local = parseHistory(localRaw);

    if (!local || Object.keys(local).length === 0) {
        if (localRaw)
            printWarning(
                `history: unusable localStorage entry left in place: ${localRaw.slice(0, 40)}`
            );

        return null;
    }

    GM_setValue(key, localRaw!);

    const count = Object.keys(local).length;
    printWarning(`history: restored ${count} entries from localStorage to "${key}"`);

    return localRaw;
}

export function saveHistory(history: TrackHistory) {
    const raw = JSON.stringify(history);

    GM_setValue(historyStorageKey(), raw);
    writeLocalRaw(raw);
}

export function loadHistory(): TrackHistory | null {
    return parseHistory(syncHistory(historyStorageKey()));
}
