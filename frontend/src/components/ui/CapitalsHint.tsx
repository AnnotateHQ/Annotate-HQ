import { typedInOtherCase } from '@/lib/typedName';

/** Under a type-the-name box: says that the name must be typed in capital
 *  letters when it was typed in another case. */
export default function CapitalsHint({ typed, name }: { typed: string; name: string }) {
  if (!typedInOtherCase(typed, name)) return null;
  return (
    <p className="text-xs text-amber-700 dark:text-amber-300" role="status">
      Type the name in capital letters.
    </p>
  );
}
