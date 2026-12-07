interface AnnotateHQLogoProps {
  size?: number;
  className?: string;
}

/**
 * The Annotate HQ brand mark (public/annotatehq-logo.png, also used as the favicon).
 *
 * The image has a transparent background and its edges fade to transparent, so it is drawn
 * directly on any background. A white tile behind it would show as a white square on the
 * beige sign-in page and sidebar.
 */
export default function AnnotateHQLogo({ size = 20, className }: AnnotateHQLogoProps) {
  return (
    <img
      src="/annotatehq-logo.png"
      width={size}
      height={size}
      alt="Annotate HQ"
      className={`object-contain p-px ${className ?? ''}`}
    />
  );
}
