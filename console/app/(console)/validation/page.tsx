import type { Metadata } from "next";
import { ValidationScreen } from "@/components/screens/ValidationScreen";

export const metadata: Metadata = { title: "Validation" };

export default function ValidationPage() {
  return <ValidationScreen />;
}
