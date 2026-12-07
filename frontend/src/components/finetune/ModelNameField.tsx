interface Props {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  /** The name used when the field is left empty (lib/modelName). */
  suggestion: string;
  className?: string;
}

/**
 * A model name field that shows a suggested name in the empty field.
 *
 * Tab (or the right arrow) fills in the suggestion, which the person can then keep or edit,
 * so changing one word does not mean typing the whole name.
 */
export default function ModelNameField({ id, value, onChange, suggestion, className }: Props) {
  const empty = value === '';
  return (
    <>
      <input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (!empty || !suggestion) return;
          if ((e.key === 'Tab' && !e.shiftKey) || e.key === 'ArrowRight') {
            e.preventDefault();
            onChange(suggestion);
          }
        }}
        placeholder={suggestion}
        maxLength={100}
        className={className}
      />
      {empty && suggestion && (
        <span className="mt-1 block text-xs font-normal text-slate-400">
          Press Tab to use this name and change it.
        </span>
      )}
    </>
  );
}
