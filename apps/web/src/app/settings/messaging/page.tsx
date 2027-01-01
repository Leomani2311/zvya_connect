"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Messaging channels moved into Integrations; keep old links and bookmarks working. */
export default function MessagingMoved() {
  const router = useRouter();
  useEffect(() => { router.replace(`/settings/integrations/messaging${window.location.search}${window.location.hash}`); }, [router]);
  return <main className="plain-main" style={{ padding: 32 }}><p className="muted">Messaging channels are now under Integrations…</p></main>;
}
