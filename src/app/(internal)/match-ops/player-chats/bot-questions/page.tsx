import type { Metadata } from "next";
import PagePermissionGuard from "@/components/PagePermissionGuard";
import BotQuestions from "./BotQuestions";

export const metadata: Metadata = { title: "Bot Questions" };

export default function BotQuestionsPage() {
  return (
    <PagePermissionGuard page="chats">
      <BotQuestions />
    </PagePermissionGuard>
  );
}
