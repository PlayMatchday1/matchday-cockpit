import AdminGuard from "@/components/AdminGuard";
import AdminSubNav from "@/components/AdminSubNav";
import CitySwitches193 from "@/components/CitySwitches193";
import PageHeader from "@/components/PageHeader";

export default function Release193Page() {
  return (
    <AdminGuard>
      <PageHeader
        title="App 1.93 switches"
        subtitle="Waitlists and the new charging rules, turned on one city at a time."
      />
      <AdminSubNav active="release-193" />
      <CitySwitches193 />
    </AdminGuard>
  );
}
