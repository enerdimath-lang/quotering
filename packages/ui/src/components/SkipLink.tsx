export function SkipLink({ targetId = 'main-content' }: { targetId?: string }) {
  return (
    <a className="qr-skip-link" href={`#${targetId}`}>
      Skip to main content
    </a>
  );
}
