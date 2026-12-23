import { AudioWorkletNodeSynthesizer, LogLevel, type ISequencer } from 'js-synthesizer';
import { applyProgramGain } from './sf2Gain';

// FluidSynth-backed audio adapter, shaped to match the subset of the legacy
// MIDI.js `MidiAudio` API that Player.svelte uses (empty / loadPlugin / noteOn /
// noteOff / programChange / stopAllNotes). Swapping the backend here keeps the
// .svelte diff minimal. Ported from klstudio's app/inc/fluidAudio.ts.
//
// Architecture: Player.svelte drives playback with a look-ahead loop — it sends
// noteOn/noteOff with an absolute performance.now()-based timestamp each note
// should sound. We forward those to FluidSynth's Sequencer via
// sendEventAt(event, dtMs, isAbsolute=false), i.e. "play in dtMs milliseconds",
// which preserves the look-ahead timing without reconciling performance.now()
// against the sequencer's own tick origin.
//
// Fallback: the FluidSynth soundfont is large (~40 MB) and takes a moment to
// fetch + decode. While it loads, we fall back to the legacy MIDI.js WebAudio
// player (a small, locally-bundled acoustic-grand-piano soundfont) so playback
// is audible immediately. Once FluidSynth is ready we switch to it
// transparently.
//
// SvelteKit notes vs. the klstudio (Vue) original:
//  - The legacy MidiAudio comes from the music-widgets UMD bundle on `window`,
//    not an npm import, so it is injected via init() rather than imported here.
//  - Static asset URLs are resolved against the SvelteKit `base` path, also
//    passed in through init().

// Minimal shape of the legacy music-widgets MidiAudio we rely on.
interface LegacyMidiAudioLike {
	WebAudio: {
		empty(): boolean;
		needsWarmup?(): boolean;
		awaitWarmup?(): Promise<void>;
	};
	loadPlugin(opts: { soundfontUrl: string; api: string }): Promise<void>;
	noteOn(channel: number, note: number, velocity: number, timestamp: number): void;
	noteOff(channel: number, note: number, timestamp: number): void;
	programChange(channel: number, program: number): void;
	controlChange?(channel: number, control: number, value: number, timestamp: number): void;
	stopAllNotes(): void;
}

// SoundFont filename (served from static/soundfont/). Swap this file to upgrade
// audio quality — no code change needed. A General MIDI .sf2/.sf3 gives 128
// instruments; the legacy single-piano soundfont made every program sound as
// piano. Currently MuseScore_General GM (~40 MB, .sf3; ogg-compressed samples —
// requires the libfluidsynth with-libsndfile build below).
const SOUNDFONT_FILE = 'soundfont/gm.sf3';

// FluidSynth WASM runtime, copied into static/fluid/. The with-libsndfile build
// is required to decode .sf3 (ogg-compressed) soundfonts; it also reads .sf2.
const LIBFLUIDSYNTH_FILE = 'fluid/libfluidsynth-2.4.6-with-libsndfile.js';
const WORKLET_FILE = 'fluid/js-synthesizer.worklet.js';

let audioCtx: AudioContext | null = null;
let synth: AudioWorkletNodeSynthesizer | null = null;
let seq: ISequencer | null = null;
let loaded = false;
let loadingPromise: Promise<void> | null = null;

// Legacy MIDI.js fallback (single-piano), used until FluidSynth finishes loading.
let legacy: LegacyMidiAudioLike | null = null;
let legacyReady = false;

// Base path for static assets (SvelteKit `base`), set in init().
let baseUrl = '';

const assetUrl = (file: string): string => `${baseUrl}/${file}`;

// True once the (preferred) FluidSynth backend has finished loading.
const ready = (): boolean => loaded;

// True while FluidSynth is still loading — the UI shows a spinner during this.
// Note: not "empty"; the legacy fallback may already be producing sound.
const loading = (): boolean => !loaded && !!loadingPromise;

// Whether any backend can produce sound yet (FluidSynth or the legacy fallback).
const empty = (): boolean => !loaded && !legacyReady;

// Inject the legacy UMD MidiAudio and the SvelteKit base path. Must be called
// once before loadPlugin().
const init = (legacyMidiAudio: LegacyMidiAudioLike, base: string): void => {
	legacy = legacyMidiAudio;
	baseUrl = base;
};

const loadPlugin = async (): Promise<void> => {
	if (loaded)
		return;
	if (loadingPromise)
		return loadingPromise;

	// Start the lightweight legacy fallback immediately so playback is audible
	// while the large FluidSynth soundfont downloads. Failure here is non-fatal.
	if (legacy && legacy.WebAudio.empty()) {
		legacy
			.loadPlugin({ soundfontUrl: `${baseUrl}/soundfont/`, api: 'webaudio' })
			.then(() => (legacyReady = true))
			.catch((err: unknown) => console.warn('Legacy fallback audio failed to load:', err));
	} else if (legacy) {
		legacyReady = true;
	}

	loadingPromise = (async () => {
		audioCtx = new AudioContext();

		// Both modules load into the AudioWorklet scope; libfluidsynth must come first.
		await audioCtx.audioWorklet.addModule(assetUrl(LIBFLUIDSYNTH_FILE));
		await audioCtx.audioWorklet.addModule(assetUrl(WORKLET_FILE));

		synth = new AudioWorkletNodeSynthesizer();
		synth.init(audioCtx.sampleRate);

		// createAudioNode MUST be called before any other synth method.
		const node = synth.createAudioNode(audioCtx);
		node.connect(audioCtx.destination);
		// The bundled libfluidsynth stubs fluid_stat/fluid_file_test and logs an error
		// for every probe; suppress those non-fatal errors inside the worklet.
		(synth as unknown as { _handleLoggingChanged(level: number): void })._handleLoggingChanged(LogLevel.Error);

		const sfontBuffer = await (await fetch(assetUrl(SOUNDFONT_FILE))).arrayBuffer();
		// Balance the GM presets in memory (piano/strings); gm.sf3 stays stock.
		await synth.loadSFont(applyProgramGain(sfontBuffer));

		seq = await synth.createSequencer();
		await seq.registerSynthesizer(synth);
		seq.setTimeScale(1000); // 1 tick = 1 ms, matching performance.now()

		// Hand off from the fallback: silence any of its lingering notes.
		if (legacyReady && legacy)
			legacy.stopAllNotes();

		loaded = true;
		console.log('FluidSynth soundfont loaded.');
	})();

	return loadingPromise;
};

// Resume audio output; must be called from a user gesture (autoplay policy).
// Warms up both the FluidSynth AudioContext and the legacy fallback.
const resume = async (): Promise<void> => {
	if (audioCtx && audioCtx.state === 'suspended')
		await audioCtx.resume();
	if (legacyReady && legacy && legacy.WebAudio.needsWarmup?.())
		await legacy.WebAudio.awaitWarmup?.();
};

// Convert an absolute performance.now()-based timestamp into a relative
// "milliseconds from now" delay for the sequencer.
const delayFromNow = (timestamp: number): number => Math.max(0, timestamp - performance.now());

const noteOn = (channel: number, note: number, velocity: number, timestamp: number): void => {
	if (seq) {
		seq.sendEventAt({ type: 'noteon', channel, key: note, vel: velocity }, delayFromNow(timestamp), false);
		return;
	}
	if (legacyReady && legacy)
		legacy.noteOn(channel, note, velocity, timestamp);
};

const noteOff = (channel: number, note: number, timestamp: number): void => {
	if (seq) {
		seq.sendEventAt({ type: 'noteoff', channel, key: note }, delayFromNow(timestamp), false);
		return;
	}
	if (legacyReady && legacy)
		legacy.noteOff(channel, note, timestamp);
};

const programChange = (channel: number, program: number): void => {
	if (seq) {
		seq.sendEventAt({ type: 'programchange', channel, preset: program }, 0, false);
		return;
	}
	if (legacyReady && legacy)
		legacy.programChange(channel, program);
};

// Forward a MIDI control-change event (sustain pedal CC64, volume CC7, pan CC10,
// expression CC11, etc.) to FluidSynth, which honours them per-channel. Verovio
// emits these from MEI <pedal>/dynamics, so e.g. sustain-pedal spans play back
// correctly. The legacy MIDI.js fallback has no CC support, so CC is dropped
// while it is the active backend (only during the brief soundfont load).
const controlChange = (channel: number, control: number, value: number, timestamp: number): void => {
	if (seq) {
		seq.sendEventAt({ type: 'controlchange', channel, control, value }, delayFromNow(timestamp), false);
		return;
	}
	if (legacyReady && legacy)
		legacy.controlChange?.(channel, control, value, timestamp);
};

const stopAllNotes = (): void => {
	if (seq)
		seq.removeAllEvents(); // drop the in-flight look-ahead window
	if (synth) {
		for (let ch = 0; ch < 16; ++ch) {
			// Reset the hold pedals BEFORE silencing: removeAllEvents() above may
			// have discarded a not-yet-played pedal-off (CC64=0) that was waiting
			// in the look-ahead window, leaving the channel stuck "sustain on".
			// Any note played afterwards would then hang forever under the phantom
			// pedal. Explicitly lift sustain (CC64), sostenuto (CC66) and soft
			// (CC67) so the channel starts clean.
			synth.midiControl(ch, 64, 0);
			synth.midiControl(ch, 66, 0);
			synth.midiControl(ch, 67, 0);
			synth.midiAllSoundsOff(ch);
		}
	}
	if (legacyReady && legacy)
		legacy.stopAllNotes();
};

export default {
	init,
	empty,
	loading,
	ready,
	loadPlugin,
	resume,
	noteOn,
	noteOff,
	programChange,
	controlChange,
	stopAllNotes
};
