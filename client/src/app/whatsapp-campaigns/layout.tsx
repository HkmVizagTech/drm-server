import DashboardLayout from "@/components/dashboard-layout";

export default function Layout({ children }: LayoutProps<"/whatsapp-campaigns">) {
  return <DashboardLayout>{children}</DashboardLayout>;
}
