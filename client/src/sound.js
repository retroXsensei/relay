let context;
const CHIMES = {
  'step-done': [[659, 0], [988, 0.09]],
  'queue-done': [[523, 0], [659, 0.1], [784, 0.2], [1047, 0.3]],
  'step-failed': [[330, 0], [247, 0.14]],
  'lanes-done': [[523, 0], [659, 0.1], [784, 0.2], [1047, 0.3]],
  'lanes-failed': [[330, 0], [247, 0.14], [196, 0.28]],
  limited: [[494, 0], [392, 0.16]],
  failover: [[392, 0], [523, 0.12]],
  // Urgent on purpose: an agent is standing still until you answer.
  approval: [[880, 0], [1175, 0.1], [880, 0.28], [1175, 0.38], [880, 0.56], [1175, 0.66]],
  'queue-failed': [[330, 0], [247, 0.14], [196, 0.28]],
};

export function chime(kind) {
  if (!CHIMES[kind]) return;
  context ??= new AudioContext();
  context.resume();
  for (const [frequency, delay] of CHIMES[kind]) {
    const at = context.currentTime + delay;
    const tone = context.createOscillator();
    const gain = context.createGain();
    tone.type = 'triangle';
    tone.frequency.value = frequency;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.09, at + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.4);
    tone.connect(gain).connect(context.destination);
    tone.start(at);
    tone.stop(at + 0.42);
  }
}
