import type { Metadata } from "next";
import { EventsScreen } from "@/components/screens/EventsScreen";

export const metadata: Metadata = { title: "Event review" };

export default function EventsPage() {
  return <EventsScreen />;
}
