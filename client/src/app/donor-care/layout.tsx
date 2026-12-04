import DashboardLayout from "@/components/dashboard-layout";

export default function Layout({ children }: LayoutProps<"/donor-care">) {
  return <DashboardLayout>{children}</DashboardLayout>;
}
