export type TranslationAudioDiagnostics = {
  microphoneEnabled: boolean | null;
  microphoneMuted: boolean | null;
  microphoneLevel: number | null;
  sentPackets: number | null;
  receivedPackets: number | null;
  englishLevel: number | null;
  statsAvailable: boolean;
};

export function unknownAudioDiagnostics(): TranslationAudioDiagnostics {
  return {
    microphoneEnabled: null,
    microphoneMuted: null,
    microphoneLevel: null,
    sentPackets: null,
    receivedPackets: null,
    englishLevel: null,
    statsAvailable: false,
  };
}

type EnergySample = { energy: number; duration: number };
type DirectionSample = {
  sources: number;
  level: number | null;
  energy: EnergySample | null;
};
type StatsEntry = Record<string, unknown>;
const MAX_REPORT_ENTRIES = 128;

function safeNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}
function levelNumber(value: unknown): value is number {
  return safeNumber(value) && value <= 1;
}
function isAudio(entry: StatsEntry) {
  // Accept modern kind or legacy mediaType, but never an explicit video entry.
  return (
    (entry.kind === "audio" || entry.mediaType === "audio") &&
    (entry.kind === undefined || entry.kind === "audio") &&
    (entry.mediaType === undefined || entry.mediaType === "audio")
  );
}
function packetSum(sum: number | null, value: unknown): number | null {
  if (!safeNumber(value) || !Number.isSafeInteger(value)) return sum;
  // An overflow invalidates the aggregate rather than displaying a partial sum.
  const next = (sum ?? 0) + value;
  return Number.isSafeInteger(next) ? next : Number.NaN;
}
function collectLevel(entry: StatsEntry, direction: DirectionSample) {
  direction.sources += 1;
  if (levelNumber(entry.audioLevel))
    direction.level = Math.max(direction.level ?? 0, entry.audioLevel);
  const energy = entry.totalAudioEnergy;
  const duration = entry.totalSamplesDuration;
  // The supported topology has exactly one source per direction. Never retain
  // raw report keys/IDs or try to associate ambiguous sources across samples.
  direction.energy =
    direction.sources === 1 && safeNumber(energy) && safeNumber(duration)
      ? { energy, duration }
      : null;
}
function intervalLevel(
  direction: DirectionSample,
  before: EnergySample | null
): number | null {
  if (direction.level !== null) return direction.level;
  const sample = direction.energy;
  if (direction.sources !== 1 || !sample || !before) return null;
  const energyDelta = sample.energy - before.energy;
  const durationDelta = sample.duration - before.duration;
  // Counter resets, missing baselines and unchanged sample time are unknown.
  if (energyDelta < 0 || durationDelta <= 0) return null;
  const rms = Math.sqrt(energyDelta / durationDelta);
  return levelNumber(rms) ? rms : null;
}

/** Only two numeric energy/duration baselines survive a bounded report read. */
export class TranslationAudioStatsSampler {
  private microphoneEnergy: EnergySample | null = null;
  private englishEnergy: EnergySample | null = null;

  reset() {
    this.microphoneEnergy = null;
    this.englishEnergy = null;
  }

  read(report: unknown): TranslationAudioDiagnostics {
    try {
      // RTCStatsReport is map-like, including without a global constructor.
      if (
        !report ||
        typeof report !== "object" ||
        !("forEach" in report) ||
        typeof report.forEach !== "function" ||
        !("size" in report) ||
        !safeNumber(report.size) ||
        !Number.isSafeInteger(report.size) ||
        report.size > MAX_REPORT_ENTRIES
      ) {
        this.reset();
        return unknownAudioDiagnostics();
      }
      const size = report.size;
      let entries = 0;
      const result = unknownAudioDiagnostics();
      const microphone: DirectionSample = {
        sources: 0,
        level: null,
        energy: null,
      };
      const english: DirectionSample = {
        sources: 0,
        level: null,
        energy: null,
      };
      // Deliberately do not accept or inspect the callback's raw report key.
      report.forEach((value: unknown) => {
        entries += 1;
        if (
          entries > size ||
          entries > MAX_REPORT_ENTRIES ||
          !value ||
          typeof value !== "object" ||
          Array.isArray(value) ||
          typeof (value as StatsEntry).type !== "string"
        )
          throw new Error("Invalid audio stats report");
        const entry = value as StatsEntry;
        if (!isAudio(entry)) return;
        if (entry.type === "outbound-rtp") {
          result.sentPackets = packetSum(result.sentPackets, entry.packetsSent);
        } else if (entry.type === "inbound-rtp") {
          result.receivedPackets = packetSum(
            result.receivedPackets,
            entry.packetsReceived
          );
          collectLevel(entry, english);
        } else if (entry.type === "media-source") {
          collectLevel(entry, microphone);
        }
      });
      if (entries !== size) throw new Error("Invalid audio stats report");
      result.microphoneLevel = intervalLevel(microphone, this.microphoneEnergy);
      result.englishLevel = intervalLevel(english, this.englishEnergy);
      this.microphoneEnergy = microphone.energy;
      this.englishEnergy = english.energy;
      if (!Number.isSafeInteger(result.sentPackets)) result.sentPackets = null;
      if (!Number.isSafeInteger(result.receivedPackets))
        result.receivedPackets = null;
      result.statsAvailable = true;
      return result;
    } catch {
      // Malformed/throwing browser stats are diagnostics-only, never media errors.
      this.reset();
      return unknownAudioDiagnostics();
    }
  }
}
