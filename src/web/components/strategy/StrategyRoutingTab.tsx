import { Save } from "lucide-react";
import { KEY_POOL_PROVIDERS, type KeyPoolProvider, type SystemSettings } from "@shared/contracts";
import { ProviderOrderFields } from "../ProviderOrderFields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { StrategyPanelProps } from "./strategy-types";

const MAX_RESULT_BUDGET_CHARS = 1_000_000;
const MIN_RESULT_BUDGET_CHARS = 1_000;
const RESULT_BUDGET_STEP = 1_000;

type ResultBudget = SystemSettings["mcpResultBudget"];

const PROVIDER_LABELS: Record<KeyPoolProvider, string> = {
  tavily: "Tavily",
  firecrawl: "Firecrawl",
  keenable: "Keenable",
};

function parseBudgetChars(value: string, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(
    MAX_RESULT_BUDGET_CHARS,
    Math.max(MIN_RESULT_BUDGET_CHARS, Math.trunc(parsed)),
  );
}

function normalizeResultBudget(
  current: ResultBudget,
  patch: Partial<ResultBudget>,
): ResultBudget {
  const next = { ...current, ...patch };
  if (next.firstResponseChars > next.pageChars) {
    next.pageChars = next.firstResponseChars;
  }
  if (next.pageChars > next.hardResponseChars) {
    next.hardResponseChars = next.pageChars;
  }
  return next;
}

export function StrategyRoutingTab(props: StrategyPanelProps) {
  const singleProvider = props.system.genericRoutingMode === "single_provider";
  const resultBudget = props.system.mcpResultBudget;

  function updateResultBudget(patch: Partial<ResultBudget>) {
    props.setSystem((current) => ({
      ...current,
      mcpResultBudget: normalizeResultBudget(current.mcpResultBudget, patch),
    }));
  }

  return (
    <div className="grid gap-4">
      <div className="rounded-lg border border-border/70 bg-muted/20 p-4">
        <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
          Affected tools
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {props.toolSurface.genericRouting.affectedTools.map((tool) => (
            <Badge key={tool} variant="neutral">
              {tool}
            </Badge>
          ))}
        </div>
        <p className="mt-3 text-sm text-muted-foreground">
          Routing skips providers without usable keys. Web Map supports Tavily and Firecrawl.
        </p>
      </div>

      <div className="grid max-w-sm gap-2">
        <Label htmlFor="generic-routing-mode">Routing Mode</Label>
        <Select
          disabled={props.loading}
          value={props.system.genericRoutingMode}
          onValueChange={(value) => {
            const nextMode = value as SystemSettings["genericRoutingMode"];
            props.setSystem((current) => {
              const primary = current.genericProviderOrder[0] ?? "tavily";
              return {
                ...current,
                genericRoutingMode: nextMode,
                genericProviderOrder: nextMode === "single_provider"
                  ? [primary]
                  : [primary, ...KEY_POOL_PROVIDERS.filter((provider) => provider !== primary)],
              };
            });
          }}
        >
          <SelectTrigger id="generic-routing-mode" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="single_provider">Single provider</SelectItem>
            <SelectItem value="ordered_failover">Ordered failover</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <ProviderOrderFields
        id="generic-provider-order"
        order={props.system.genericProviderOrder}
        choices={KEY_POOL_PROVIDERS}
        labels={PROVIDER_LABELS}
        min={singleProvider ? 1 : KEY_POOL_PROVIDERS.length}
        max={singleProvider ? 1 : KEY_POOL_PROVIDERS.length}
        disabled={props.loading}
        onChange={(order) => props.setSystem((current) => ({ ...current, genericProviderOrder: order }))}
      />

      <div className="rounded-lg border border-border/70 bg-muted/20 p-4">
        <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
          MCP result budget
        </div>
        <div className="mt-3 grid gap-3 2xl:grid-cols-3">
          <div className="grid gap-2">
            <Label className="text-sm font-medium">First Response Chars</Label>
            <Input
              className="font-mono"
              disabled={props.loading}
              inputMode="numeric"
              max={MAX_RESULT_BUDGET_CHARS}
              min={MIN_RESULT_BUDGET_CHARS}
              step={RESULT_BUDGET_STEP}
              type="number"
              value={resultBudget.firstResponseChars}
              onChange={(event) =>
                updateResultBudget({
                  firstResponseChars: parseBudgetChars(
                    event.target.value,
                    resultBudget.firstResponseChars,
                  ),
                })
              }
            />
            <p className="text-muted-foreground text-xs">Initial preview size.</p>
          </div>

          <div className="grid gap-2">
            <Label className="text-sm font-medium">Page Chars</Label>
            <Input
              className="font-mono"
              disabled={props.loading}
              inputMode="numeric"
              max={MAX_RESULT_BUDGET_CHARS}
              min={MIN_RESULT_BUDGET_CHARS}
              step={RESULT_BUDGET_STEP}
              type="number"
              value={resultBudget.pageChars}
              onChange={(event) =>
                updateResultBudget({
                  pageChars: parseBudgetChars(event.target.value, resultBudget.pageChars),
                })
              }
            />
            <p className="text-muted-foreground text-xs">Follow-up page size.</p>
          </div>

          <div className="grid gap-2">
            <Label className="text-sm font-medium">Hard Response Chars</Label>
            <Input
              className="font-mono"
              disabled={props.loading}
              inputMode="numeric"
              max={MAX_RESULT_BUDGET_CHARS}
              min={MIN_RESULT_BUDGET_CHARS}
              step={RESULT_BUDGET_STEP}
              type="number"
              value={resultBudget.hardResponseChars}
              onChange={(event) =>
                updateResultBudget({
                  hardResponseChars: parseBudgetChars(
                    event.target.value,
                    resultBudget.hardResponseChars,
                  ),
                })
              }
            />
            <p className="text-xs text-muted-foreground">Absolute response cap.</p>
          </div>
        </div>
      </div>

      <div className="flex justify-end">
        <Button disabled={props.loading} type="button" onClick={props.onSave}>
          <Save size={14} />
          Save Routing
        </Button>
      </div>
    </div>
  );
}
