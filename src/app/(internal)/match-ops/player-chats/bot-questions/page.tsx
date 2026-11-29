import type { Metadata } from "next";
import PagePermissionGuard from "@/components/PagePermissionGuard";
import MobileBottomNav from "@/components/MobileBottomNav";
import BotQuestions from "./BotQuestions";

export const metadata: Metadata = { title: "Bot Questions" };

// The same full-bleed shell as Player Chats (../page.tsx): the layout gives every /player-chats route the
// chat treatment, so this page escapes <main>'s width and padding the same way and fills the screen.
export default function BotQuestionsPage() {
  return (
    <PagePermissionGuard page="chats">
      <div
        className="relative left-1/2 flex h-[calc(100dvh-var(--appbar-h))] w-screen -translate-x-1/2 flex-col md:h-[calc(100dvh-var(--nav-h))]"
        style={{ marginTop: "calc(-1 * var(--main-pt))", marginBottom: "calc(-1 * (60px + var(--bottom-nav-h)))" }}
      >
        <BotQuestions />
        <MobileBottomNav inline />
      </div>
    </PagePermissionGuard>
  );
}
