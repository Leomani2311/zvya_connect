"use client";

import { useEffect, useState } from "react";

export function useOrganisationId() {
  const [organisationId, setOrganisationId] = useState("");
  useEffect(() => {
    setOrganisationId(localStorage.getItem("zyva_organisation") ?? "");
    const onChange = (event: Event) => setOrganisationId((event as CustomEvent<string>).detail);
    window.addEventListener("zyva:organisation", onChange);
    return () => window.removeEventListener("zyva:organisation", onChange);
  }, []);
  return organisationId;
}
