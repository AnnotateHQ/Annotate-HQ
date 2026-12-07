/**
 * The platform's name as a wordmark: ANNOTATE with HQ raised after it, like
 * an exponent. Screen readers hear "Annotate HQ".
 */
export default function AnnotateHQWordmark() {
  return (
    <>
      <span aria-hidden="true">
        ANNOTATE
        <span className="relative -top-[0.6em] ml-[0.08em] text-[0.55em] font-bold">HQ</span>
      </span>
      <span className="sr-only">Annotate HQ</span>
    </>
  );
}
