/**
 * Runtime SoundFont gain trim: patch preset-level initialAttenuation generators
 * in memory before FluidSynth loads the SF2/SF3, instead of editing the shipped
 * gm.sf3. The score/MIDI stays soundfont-neutral; swapping the soundfont means
 * retuning PROGRAM_GAIN_DB here.
 *
 * MuseScore_General (gm.sf3) is unbalanced between presets: its string presets
 * are much hotter than the piano at the same velocity. FluidSynth applies the
 * SoundFont initialAttenuation generator at ~0.4× its nominal centibel value
 * (measured: +50 cB -> -2.0 dB), so a target dB trim needs
 *   delta_cB = -target_dB * 10 / FLUIDSYNTH_ATTENUATION_SCALE
 * on every preset-level initialAttenuation generator (oper 48) of the program's
 * zones in bank 0.
 */
export const FLUIDSYNTH_ATTENUATION_SCALE = 0.4;

/** Target loudness trim per GM program (bank 0), in dB. Tune here. */
export const PROGRAM_GAIN_DB: Record<number, number> = {
	0: 4, 1: 4, 2: 4, 3: 4,					// acoustic / grand pianos
	11: 10,					// vibraphone
	40: -9.2, 41: -9.2, 42: -9.2, 43: -9.2, 44: -9.2, 45: -9.2,	// violin, viola, cello, contrabass, tremolo, pizzicato
	46: 6,					// harp
	48: -9.2, 49: -9.2, 50: -9.2, 51: -9.2,	// string ensembles / synth strings
};

const GEN_INITIAL_ATTENUATION = 48;

const readTag = (bytes: Uint8Array, offset: number): string =>
	String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);

interface PdtaChunks {
	phdr: number; phdrSize: number;
	pbag: number; pbagSize: number;
	pgen: number; pgenSize: number;
}

const findPdta = (bytes: Uint8Array, view: DataView): PdtaChunks | null => {
	if (bytes.length < 12 || readTag(bytes, 0) !== 'RIFF' || readTag(bytes, 8) !== 'sfbk')
		return null;
	const found: Partial<PdtaChunks> = {};
	let pos = 12;
	while (pos + 8 <= bytes.length) {
		const tag = readTag(bytes, pos);
		const size = view.getUint32(pos + 4, true);
		const dataStart = pos + 8;
		if (tag === 'LIST' && dataStart + 4 <= bytes.length && readTag(bytes, dataStart) === 'pdta') {
			let sub = dataStart + 4;
			const subEnd = Math.min(bytes.length, dataStart + size);
			while (sub + 8 <= subEnd) {
				const subTag = readTag(bytes, sub);
				const subSize = view.getUint32(sub + 4, true);
				if (subTag === 'phdr') { found.phdr = sub + 8; found.phdrSize = subSize; }
				else if (subTag === 'pbag') { found.pbag = sub + 8; found.pbagSize = subSize; }
				else if (subTag === 'pgen') { found.pgen = sub + 8; found.pgenSize = subSize; }
				sub += 8 + subSize + (subSize & 1);
			}
		}
		pos += 8 + size + (size & 1);
	}
	if (found.phdr === undefined || found.pbag === undefined || found.pgen === undefined)
		return null;
	return found as PdtaChunks;
};

/**
 * Return a copy of an SF2/SF3 ArrayBuffer with the preset attenuation of the
 * configured GM programs shifted. Unknown formats pass through unchanged.
 */
export const applyProgramGain = (
	buffer: ArrayBuffer,
	gainsDb: Record<number, number> = PROGRAM_GAIN_DB,
): ArrayBuffer => {
	const out = buffer.slice(0);
	const bytes = new Uint8Array(out);
	const view = new DataView(out);
	const pdta = findPdta(bytes, view);
	if (!pdta) return out;

	const presetCount = Math.floor(pdta.phdrSize / 38) - 1;	// last record is the terminal sentinel
	const bagCount = Math.floor(pdta.pbagSize / 4);
	if (presetCount <= 0 || bagCount <= 0) return out;

	const presetAt = (i: number) => {
		const base = pdta.phdr + i * 38;
		return {
			preset: view.getUint16(base + 20, true),
			bank: view.getUint16(base + 22, true),
			bag: view.getUint16(base + 24, true),
		};
	};

	for (let i = 0; i < presetCount; i++) {
		const p = presetAt(i);
		const gainDb = p.bank === 0 ? gainsDb[p.preset] : undefined;
		if (gainDb === undefined) continue;
		const deltaCb = -Math.round((gainDb * 10) / FLUIDSYNTH_ATTENUATION_SCALE);
		if (deltaCb === 0) continue;
		const bagStart = p.bag;
		const bagEnd = Math.min(bagCount, presetAt(i + 1).bag);
		for (let b = bagStart; b < bagEnd && b + 1 < bagCount; b++) {
			const genStart = view.getUint16(pdta.pbag + b * 4, true);
			const genEnd = view.getUint16(pdta.pbag + (b + 1) * 4, true);
			for (let g = genStart; g < genEnd; g++) {
				const genOff = pdta.pgen + g * 4;
				if (genOff + 4 > pdta.pgen + pdta.pgenSize) break;
				if (view.getUint16(genOff, true) !== GEN_INITIAL_ATTENUATION) continue;
				const amount = view.getInt16(genOff + 2, true);
				view.setInt16(genOff + 2, Math.max(-1440, Math.min(1440, amount + deltaCb)), true);
			}
		}
	}
	return out;
};
