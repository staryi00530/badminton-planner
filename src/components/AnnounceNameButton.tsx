import { C } from '../constants';

export default function AnnounceNameButton({ name }: { name: string }) {
  if (!name.trim() || !window.speechSynthesis || !window.SpeechSynthesisUtterance) return null;

  const announce = () => {
    const utterance = new SpeechSynthesisUtterance(name);
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  };

  return (
    <button
      type="button"
      aria-label={`Announce ${name}`}
      title={`Announce ${name}`}
      onClick={announce}
      style={{
        display: 'inline-grid', placeItems: 'center', verticalAlign: 'middle',
        minWidth: 28, minHeight: 28, marginInlineStart: 4, padding: 2,
        background: C.card, color: C.text, border: `1px solid ${C.border}`,
        borderRadius: 4, fontSize: 13, cursor: 'pointer',
      }}
    >
      <span aria-hidden="true">🔊</span>
    </button>
  );
}
