import { useState } from "react";
import { SEARCH_UPSTREAM_PROVIDERS, type SearchUpstreamProvider } from "@shared/contracts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { apiRequest } from "../../api";
import type { ToastTone } from "../Feedback";
import { ProviderOrderFields } from "../ProviderOrderFields";

const LABELS: Record<SearchUpstreamProvider, string> = {
  search_engine: "Search Engine (LLM)",
  tavily: "Tavily",
  keenable: "Keenable",
};

type SearchUpstreamCardProps = Readonly<{
  order: SearchUpstreamProvider[];
  loading: boolean;
  onSaved: (order: SearchUpstreamProvider[]) => void;
  onToast: (type: ToastTone, message: string) => void;
}>;

export function SearchUpstreamCard({ order, loading, onSaved, onToast }: SearchUpstreamCardProps) {
  const [draft, setDraft] = useState(order);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const busy = loading || saving;
  const unchanged = draft.join(",") === order.join(",");

  async function save() {
    setSaving(true);
    setError("");
    try {
      const response = await apiRequest<{ searchUpstreamOrder: SearchUpstreamProvider[] }>(
        "PUT", "/admin/search-upstream", { searchUpstreamOrder: draft },
      );
      if (!response.ok) throw new Error(response.message);
      onSaved(response.data.searchUpstreamOrder);
      onToast("success", "Search upstream saved. New searches use this routing immediately.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save search upstream. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Search Upstream</CardTitle>
        <CardDescription>
          Set the order for web_search. A fallback is used if the preceding provider fails or returns no usable result.
          Extra-source routing is configured separately.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <ProviderOrderFields
          id="search-upstream-mode"
          order={draft}
          choices={SEARCH_UPSTREAM_PROVIDERS}
          labels={LABELS}
          min={1}
          disabled={busy}
          onChange={setDraft}
        />
        <p className="text-sm text-muted-foreground">
          Tavily and Keenable require an enabled provider and API keys in its pool. Keenable uses Pro Search
          and returns source excerpts. Add it here to use it for main search.
        </p>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy || unchanged} onClick={() => { setDraft(order); setError(""); }}>
            Reset
          </Button>
          <Button type="button" disabled={busy || unchanged} onClick={() => void save()}>
            {saving ? "Saving..." : "Save Search Upstream"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
