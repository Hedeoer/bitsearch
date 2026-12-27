import { Label } from "@/components/ui/label";

export function ProviderOrderFields<T extends string>({
  id, order, choices, labels, min, max = choices.length, disabled, onChange,
}: {
  id: string;
  order: T[];
  choices: readonly T[];
  labels: Record<T, string>;
  min: number;
  max?: number;
  disabled: boolean;
  onChange: (order: T[]) => void;
}) {
  function setPosition(index: number, value: string) {
    if (!value) {
      onChange(order.filter((_, position) => position !== index));
      return;
    }
    const candidate = choices.find((choice) => choice === value);
    if (!candidate) return;
    const next = [...order];
    const previousPosition = order.indexOf(candidate);
    if (previousPosition !== -1) next[previousPosition] = next[index];
    next[index] = candidate;
    onChange(next);
  }

  const length = Math.min(order.length + 1, max);
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {Array.from({ length }, (_, index) => {
        const fieldId = index === 0 ? id : id + "-" + (index + 1);
        const current = order[index];
        return (
          <div className="grid gap-2" key={fieldId}>
            <Label htmlFor={fieldId}>{index === 0 ? "Primary Provider" : "Fallback " + index}</Label>
            <select
              className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50"
              id={fieldId}
              value={current ?? ""}
              disabled={disabled}
              onChange={(event) => setPosition(index, event.target.value)}
            >
              {(!current || (index >= min && order.length > min)) && <option value="">None</option>}
              {choices.filter((choice) => current || !order.includes(choice)).map((choice) => (
                <option key={choice} value={choice}>{labels[choice]}</option>
              ))}
            </select>
          </div>
        );
      })}
    </div>
  );
}
