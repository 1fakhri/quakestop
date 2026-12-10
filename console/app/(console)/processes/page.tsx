import type { Metadata } from "next";
import { ProcessesScreen } from "@/components/screens/ProcessesScreen";
import { readShippedProcs } from "@/lib/procs-server";

export const metadata: Metadata = { title: "Processes & drills" };

export default function ProcessesPage() {
  return <ProcessesScreen procs={readShippedProcs()} />;
}
