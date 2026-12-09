import type { Metadata } from "next";
import { EventReviewScreen } from "@/components/screens/EventReviewScreen";

export const metadata: Metadata = { title: "Event review" };

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export default async function EventReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <EventReviewScreen id={decode(id)} />;
}
