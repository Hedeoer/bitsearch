import { useEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { subscribeManualCopy, type ManualCopyRequest } from "../lib/clipboard";

export function ManualCopyDialog() {
  const [request, setRequest] = useState<ManualCopyRequest | null>(null);
  const fieldRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  useEffect(() => subscribeManualCopy((next) => setRequest(next)), []);

  useEffect(() => {
    if (!request) {
      return;
    }
    const timer = window.setTimeout(() => {
      fieldRef.current?.focus();
      fieldRef.current?.select();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [request]);

  const isMultiline = Boolean(request && (request.value.includes("\n") || request.value.length > 140));

  function selectAll() {
    fieldRef.current?.focus();
    fieldRef.current?.select();
  }

  return (
    <Dialog open={Boolean(request)} onOpenChange={(open) => !open && setRequest(null)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Copy className="size-4 text-primary" />
            Manual Copy: {request?.label ?? "Value"}
          </DialogTitle>
          <DialogDescription>
            Automatic clipboard access is restricted over plain HTTP. The value is selected below — press Ctrl+C (or Cmd+C) to copy it.
          </DialogDescription>
        </DialogHeader>

        {request ? (
          isMultiline ? (
            <Textarea
              ref={(node) => {
                fieldRef.current = node;
              }}
              className="max-h-64 font-mono text-xs"
              readOnly
              rows={6}
              value={request.value}
              onFocus={(event) => event.currentTarget.select()}
            />
          ) : (
            <Input
              ref={(node) => {
                fieldRef.current = node;
              }}
              className="font-mono text-xs"
              readOnly
              value={request.value}
              onFocus={(event) => event.currentTarget.select()}
            />
          )
        ) : null}

        <DialogFooter>
          <Button size="sm" type="button" variant="secondary" onClick={selectAll}>
            Select All
          </Button>
          <Button size="sm" type="button" onClick={() => setRequest(null)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
