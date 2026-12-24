import AdminGuard from "@/components/AdminGuard";
import AdminSubNav from "@/components/AdminSubNav";
import CitySwitches193 from "@/components/CitySwitches193";
import PageHeader from "@/components/PageHeader";

export default function Release193Page() {
  return (
    <AdminGuard>
      <PageHeader
        title="App 1.93 switches"
        subtitle="Whether 1.93 is on, which cities keep today's payments, and moving existing matches onto 1.93."
      />
      <AdminSubNav active="release-193" />
      <CitySwitches193 />
    </AdminGuard>
  );
}
