"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import {
  Warehouse,
  Users,
  Settings,
  ClipboardList,
  Layers,
  FileSpreadsheet,
  History,
  User,
  LogOut,
  Bell,
  HelpCircle,
  Grid,
  ArrowLeftRight,
  Plus,
  Menu,
  X,
  AlertTriangle,
  Building,
  CheckCircle,
  FileText,
  LayoutDashboard,
  RotateCcw,
  PackageCheck,
  ClipboardCheck,
  Flame,
  TrendingDown,
  ShoppingCart,
  Truck,
  ShieldCheck,
  UserPlus,
  ChevronDown,
  Check,
  Upload,
  BarChart3,
} from "lucide-react";
import { supabase } from "@/lib/supabaseClient";
import { routeForRole, type UserRole } from "@/lib/models/user";

interface DashboardLayoutProps {
  children: React.ReactNode;
}

interface HeaderNotification {
  id: string | number;
  type: string;
  title: string;
  message: string;
  time?: string;
  is_read?: boolean;
  entity?: string | null;
  entity_label?: string | null;
  link?: string | null;
}

interface AuthSessionProfile {
  full_name: string | null;
  role: string;
  sbu_id: string | null;
  sbu_name: string | null;
  licensed: boolean;
  license_type: string | null;
  license_expires_at: string | null;
}

interface RoleContextOption {
  id: string;
  role: string;
  sbu_id: string | null;
  sbu_name: string | null;
  unit_id: string | null;
  unit_name: string | null;
  is_active: boolean;
  is_current: boolean;
}

export default function DashboardLayout({ children }: DashboardLayoutProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [userName, setUserName] = useState("User");
  const [userRole, setUserRole] = useState("UNIT_STAFF");
  const [sbuName, setSbuName] = useState("Finance & Admin SBU");
  const [loading, setLoading] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notifications, setNotifications] = useState<HeaderNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [avatarMenuOpen, setAvatarMenuOpen] = useState(false);
  const [contexts, setContexts] = useState<RoleContextOption[]>([]);
  const [contextSwitcherOpen, setContextSwitcherOpen] = useState(false);
  const [switchingContext, setSwitchingContext] = useState(false);
  const contextSwitcherRef = useRef<HTMLDivElement>(null);
  const [supportOpen, setSupportOpen] = useState(false);
  const [supportName, setSupportName] = useState("");
  const [supportIssue, setSupportIssue] = useState("");
  const [supportSubmitting, setSupportSubmitting] = useState(false);
  const [supportError, setSupportError] = useState<string | null>(null);
  const [supportSuccess, setSupportSuccess] = useState<string | null>(null);
  const avatarRef = useRef<HTMLDivElement>(null);

  async function fetchNotifications() {
    try {
      const token = localStorage.getItem("access_token");
      if (!token) {
        // dummy mock notifications if no live backend response
        setNotifications([
          {
            id: 1,
            type: "critical",
            title: "Critical Stock Alert",
            message:
              "Stock level for SKU HZ-9902-X has dropped below the safety threshold of 50 units. Immediate replenishment required.",
            time: "10:42 AM",
            is_read: false,
            entity: "HZ-9902-X",
            entity_label: "View Product",
            link: "/admin/products",
          },
          {
            id: 2,
            type: "delay",
            title: "Transfer Request Pending",
            message:
              "Transfer request TR-2024-0042 from Finance & Admin SBU has been awaiting warehouse approval for over 24 hours.",
            time: "09:15 AM",
            is_read: false,
            entity: "TR-2024-0042",
            entity_label: "View Request",
            link: "/warehouse/queue",
          },
          {
            id: 3,
            type: "return",
            title: "Return Request Submitted",
            message:
              "IT Supplies SBU submitted return RET-0089 for 12 units of Engine Oil 10W-40. Pending BU Manager approval.",
            time: "08:30 AM",
            is_read: false,
            entity: "RET-0089",
            entity_label: "View Return",
            link: "/returns/approvals",
          },
          {
            id: 4,
            type: "system",
            title: "System Maintenance Completed",
            message:
              "The Warehouse Optimization Engine v4.2.1 is now live. Batch issuance performance improved by 30%.",
            time: "Yesterday",
            is_read: true,
            entity: null,
            entity_label: null,
            link: null,
          },
        ]);
        setUnreadCount(3);
        return;
      }
      const res = await fetch("/api/notifications", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = (await res.json()) as HeaderNotification[];
        setNotifications(data || []);
        setUnreadCount(data.filter((n) => !n.is_read).length);
      }
    } catch (e) {
      console.error(e);
    }
  }

  useEffect(() => {
    // Listen for auth state changes (token expiry, sign-out, etc.)
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT" || event === "TOKEN_REFRESHED") {
        if (event === "SIGNED_OUT") {
          localStorage.clear();
          router.push("/");
        }
      }
    });

    // Verify session is still valid on mount
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (
        !session &&
        localStorage.getItem("access_token") &&
        localStorage.getItem("access_token") !== "demo-token-123456"
      ) {
        // Real session is gone — sign out and redirect
        localStorage.clear();
        router.push("/");
        return;
      }

      const token = localStorage.getItem("access_token");
      if (token) {
        const profileResponse = await fetch("/api/auth/session", {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!profileResponse.ok) {
          await supabase.auth.signOut();
          localStorage.clear();
          router.push("/");
          return;
        }

        const profile = (await profileResponse.json()) as AuthSessionProfile;
        localStorage.setItem("user_role", profile.role);
        localStorage.setItem("user_name", profile.full_name || "User Account");
        localStorage.setItem("user_sbu", profile.sbu_name || "Assigned SBU");
        localStorage.setItem("user_sbu_id", profile.sbu_id ?? "");
        localStorage.setItem("user_licensed", String(profile.licensed));
        if (profile.license_type) localStorage.setItem("user_license_type", profile.license_type);
        if (profile.license_expires_at) {
          localStorage.setItem("user_license_expires_at", profile.license_expires_at);
        }

        // Fetch the user's full set of role/SBU assignments so we can offer a
        // context switcher when they hold more than one (e.g. BU Manager in one
        // SBU and Unit Staff in another).
        try {
          const assignmentsRes = await fetch("/api/auth/assignments", {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (assignmentsRes.ok) {
            setContexts(await assignmentsRes.json());
          }
        } catch {
          // Non-critical: the switcher simply won't be shown.
        }
      }

      // Read cached metadata or session
      const role = localStorage.getItem("user_role") || "UNIT_STAFF";
      const name = localStorage.getItem("user_name") || "Alexander Wright";
      const sbu = localStorage.getItem("user_sbu") || "Finance & Admin SBU";

      setUserRole(role);
      setUserName(name);
      setSbuName(sbu);

      // Dynamic unread count
      fetchNotifications();

      if (!token && pathname !== "/" && pathname !== "/forgot-password") {
        localStorage.clear();
        router.push("/");
        return;
      }
      setLoading(false);
    });

    return () => subscription.unsubscribe();
  }, [pathname, router]);

  // Close avatar popover when clicking outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (avatarRef.current && !avatarRef.current.contains(e.target as Node)) {
        setAvatarMenuOpen(false);
      }
      if (contextSwitcherRef.current && !contextSwitcherRef.current.contains(e.target as Node)) {
        setContextSwitcherOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  async function handleSwitchContext(assignmentId: string) {
    setSwitchingContext(true);
    try {
      const token = localStorage.getItem("access_token");
      const res = await fetch("/api/auth/assignments/active", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ assignment_id: assignmentId }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error);
      // Navigate to the new role's dashboard (full reload so every page refetches under the new context).
      const target = contexts.find((c) => c.id === assignmentId);
      const destination = target ? routeForRole(target.role as UserRole) : pathname;
      window.location.assign(destination);
    } catch {
      setSwitchingContext(false);
      setContextSwitcherOpen(false);
    }
  }

  async function handleLogout() {
    await supabase.auth.signOut();
    localStorage.clear();
    router.push("/");
  }

  function openSupportDialog() {
    setSupportName(userName === "User" ? "" : userName);
    setSupportIssue("");
    setSupportError(null);
    setSupportSuccess(null);
    setSupportOpen(true);
    setNotificationsOpen(false);
  }

  async function handleSupportSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSupportError(null);
    setSupportSuccess(null);

    const name = supportName.trim();
    const issue = supportIssue.trim();

    if (!name || !issue) {
      setSupportError("Please enter your name and the issue you need support with.");
      return;
    }

    setSupportSubmitting(true);
    try {
      const token = localStorage.getItem("access_token");
      const res = await fetch("/api/support/issues", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          name,
          issue,
          role: userRole,
          sbu: sbuName,
          path: pathname,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not send support request");

      setSupportSuccess("Support request sent.");
      setSupportIssue("");
    } catch (err: unknown) {
      setSupportError(err instanceof Error ? err.message : "Could not send support request");
    } finally {
      setSupportSubmitting(false);
    }
  }

  // Define sidebar menu options by role
  const getMenuItems = () => {
    switch (userRole) {
      case "ADMIN":
        return [
          { href: "/admin", label: "Admin Panel", icon: Grid },
          { href: "/admin/users", label: "User Management", icon: Users },
          { href: "/admin/licenses", label: "Licence Management", icon: ShieldCheck },
          { href: "/admin/sbus", label: "SBU Registry", icon: Building },
          { href: "/admin/products", label: "Product Catalogue", icon: Layers },
          { href: "/admin/settings", label: "Global Settings", icon: Settings },
          { href: "/admin/exports", label: "Export Data", icon: FileSpreadsheet },
          { href: "/admin/audit", label: "Audit Trails", icon: History },
          { href: "/admin/variance", label: "Variance Resolution", icon: AlertTriangle },
          { href: "/admin/damage", label: "Damage Ledger", icon: Flame },
          { href: "/admin/expiry", label: "Expiry Ledger", icon: AlertTriangle },
          { href: "/admin/purchase-requests", label: "Internal Control", icon: ShoppingCart },
          { href: "/reports/quantity-issued", label: "Quantity Issued Report", icon: BarChart3 },
        ];
      case "BU_MANAGER":
        return [
          { href: "/requests", label: "My Transfers", icon: ArrowLeftRight },
          { href: "/requests/new", label: "New Request", icon: Plus },
          { href: "/bu/queue", label: "BU Approval Queue", icon: ClipboardList },
          { href: "/bu/grn-approvals", label: "GRN Approvals", icon: ClipboardCheck },
          { href: "/requests/units", label: "Units & Staff", icon: Users },
          { href: "/returns/approvals", label: "Returns Approval", icon: ClipboardCheck },
          { href: "/bu/stock", label: "My Stock", icon: Layers },
          { href: "/bu/sales/import", label: "Record Sales", icon: Upload },
          { href: "/reports/quantity-issued", label: "Quantity Issued Report", icon: BarChart3 },
          { href: "/purchase-requests", label: "Purchase Requests", icon: ShoppingCart },
          { href: "/users/request", label: "Request New User", icon: UserPlus },
        ];
      case "WAREHOUSE_MANAGER":
        return [
          { href: "/warehouse", label: "Dashboard", icon: LayoutDashboard },
          { href: "/warehouse/queue", label: "Warehouse Queue", icon: ClipboardList },
          { href: "/warehouse/supplier-grn", label: "Supplier GRN Queue", icon: FileText },
          { href: "/warehouse/expected-orders", label: "Expected Orders", icon: Truck },
          { href: "/warehouse/returns", label: "Returns Incoming", icon: PackageCheck },
          { href: "/warehouse/intra-transfer", label: "Intra Transfers", icon: ArrowLeftRight },
          { href: "/warehouse/losses", label: "Loss Account", icon: TrendingDown },
          { href: "/admin/products", label: "Product Catalogue", icon: Layers },
          { href: "/admin/damage", label: "Damage Ledger", icon: Flame },
          { href: "/admin/expiry", label: "Expiry Ledger", icon: AlertTriangle },
          { href: "/users/request", label: "Request New User", icon: UserPlus },
        ];
      case "FINANCE_MANAGER":
        return [
          { href: "/finance/queue", label: "Pending Approvals", icon: ClipboardList },
          { href: "/finance/history", label: "Approval History", icon: History },
          { href: "/finance/catalogue", label: "Catalogue", icon: Layers },
          { href: "/reports/quantity-issued", label: "Quantity Issued Report", icon: BarChart3 },
          { href: "/admin/damage", label: "Damage Ledger", icon: Flame },
          { href: "/admin/expiry", label: "Expiry Ledger", icon: AlertTriangle },
          { href: "/users/request", label: "Request New User", icon: UserPlus },
        ];
      default: // UNIT_STAFF
        return [
          { href: "/requests", label: "My Transfers", icon: ArrowLeftRight },
          { href: "/requests/new", label: "New Request", icon: Plus },
          { href: "/grn/submit", label: "Receive GRN", icon: CheckCircle },
          { href: "/returns", label: "My Returns", icon: RotateCcw },
          { href: "/returns/new", label: "New Return", icon: Plus },
          { href: "/bu/stock", label: "My Stock", icon: Layers },
          { href: "/users/request", label: "Request New User", icon: UserPlus },
        ];
    }
  };

  const menuItems = getMenuItems();

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center gap-5">
        <div className="flex items-center gap-2.5">
          <Warehouse className="text-teal-600 w-8 h-8" />
          <span className="font-extrabold text-2xl tracking-tight text-[#1E293B] uppercase">
            Harvest WMS
          </span>
        </div>
        <div className="relative h-9 w-9">
          <div className="absolute inset-0 rounded-full border-2 border-slate-200"></div>
          <div className="absolute inset-0 rounded-full border-2 border-transparent border-t-primary animate-spin"></div>
        </div>
        <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">
          Loading your workspace…
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex bg-surface overflow-x-hidden">
      {/* Desktop Sidebar */}
      <aside className="fixed inset-y-0 left-0 w-[260px] bg-[#1E293B] text-slate-100 flex flex-col z-30 hidden lg:flex">
        {/* Brand identity */}
        <div className="h-16 px-6 border-b border-white/10 flex items-center gap-2.5">
          <Warehouse className="text-primary text-teal-400 w-7 h-7" />
          <span className="font-extrabold text-xl tracking-tight text-white font-sans uppercase">
            Harvest WMS
          </span>
        </div>

        {/* Navigation */}
        <nav className="no-scrollbar flex-1 py-6 flex flex-col gap-1 overflow-y-auto">
          {menuItems.map((item) => {
            const Icon = item.icon;
            const isActive = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-3.5 py-3 px-6 text-sm font-semibold transition-all ${
                  isActive
                    ? "bg-primary text-white border-l-4 border-teal-400"
                    : "text-slate-300 opacity-80 hover:opacity-100 hover:bg-slate-800"
                }`}
              >
                <Icon className="w-5 h-5 text-current" />
                {item.label}
              </Link>
            );
          })}
        </nav>
      </aside>

      {/* Main content wrapper */}
      <div className="flex-1 min-w-0 flex flex-col lg:pl-[260px] relative">
        {/* TopAppBar */}
        <header className="sticky top-0 z-40 w-full h-16 px-6 bg-surface-container-lowest border-b border-outline-variant flex justify-between items-center shadow-sm">
          <div className="flex items-center gap-4">
            <button
              onClick={() => setMobileMenuOpen(true)}
              className="p-1 text-on-surface-variant hover:bg-surface-container-low rounded-lg lg:hidden"
            >
              <Menu className="w-6 h-6" />
            </button>
            <h2 className="font-bold text-lg md:text-base text-on-surface">
              Good Day, {userName.split(" ")[0]}
            </h2>
            <div className="h-6 w-px bg-outline-variant hidden sm:block"></div>
            <div className="bg-surface-container-low border border-outline-variant text-[11px] md:text-xs text-on-surface-variant px-3 py-1 rounded-full font-bold hidden sm:flex items-center gap-2">
              <Building className="w-4 h-4 text-primary" />
              {sbuName}
            </div>
            {contexts.length > 1 && (
              <div className="relative" ref={contextSwitcherRef}>
                <button
                  type="button"
                  onClick={() => setContextSwitcherOpen((v) => !v)}
                  disabled={switchingContext}
                  className="flex items-center gap-1.5 text-[11px] md:text-xs font-bold text-primary border border-primary/30 bg-primary/5 hover:bg-primary/10 px-3 py-1 rounded-full transition-colors disabled:opacity-50"
                >
                  {userRole.replace("_", " ")} · {sbuName}
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>
                {contextSwitcherOpen && (
                  <div className="absolute left-0 top-9 w-72 bg-white border border-outline-variant rounded-xl shadow-lg z-50 overflow-hidden">
                    <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50">
                      <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">
                        Switch working context
                      </p>
                    </div>
                    <div className="py-1 max-h-72 overflow-y-auto">
                      {contexts
                        .filter((c) => c.is_active)
                        .map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => handleSwitchContext(c.id)}
                            disabled={switchingContext}
                            className="w-full flex items-center justify-between gap-2 px-4 py-2.5 text-left text-xs hover:bg-slate-50 transition-colors disabled:opacity-50"
                          >
                            <span className="flex flex-col">
                              <span className="font-bold text-slate-700">
                                {c.role.replace("_", " ")}
                              </span>
                              <span className="text-[10px] text-slate-400 font-semibold">
                                {c.sbu_name ?? "Independent"}
                                {c.unit_name ? ` · ${c.unit_name}` : ""}
                              </span>
                            </span>
                            {c.is_current && <Check className="w-4 h-4 text-primary shrink-0" />}
                          </button>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-3 md:gap-5">
            {/* Notification and Apps Group */}
            <div className="flex items-center gap-1.5 relative">
              <button
                onClick={() => setNotificationsOpen(!notificationsOpen)}
                className="p-2 text-on-surface-variant hover:bg-surface-container-low rounded-full transition-colors relative cursor-pointer"
              >
                <Bell className="w-5 h-5" />
                {unreadCount > 0 && (
                  <span className="absolute top-2 right-2 w-2 h-2 bg-error rounded-full animate-pulse"></span>
                )}
              </button>
              <button
                onClick={openSupportDialog}
                className="p-2 text-on-surface-variant hover:bg-surface-container-low rounded-full transition-colors hidden sm:block cursor-pointer"
                aria-label="Open support request dialog"
                type="button"
              >
                <HelpCircle className="w-5 h-5" />
              </button>

              {/* Quick Notifications Dropdown */}
              {notificationsOpen && (
                <div className="absolute right-0 top-12 w-80 bg-white border border-outline-variant rounded-xl shadow-lg z-50 p-4">
                  <div className="flex justify-between items-center pb-2 border-b border-outline-variant mb-3">
                    <h3 className="font-bold text-sm text-on-surface">Recent Alerts</h3>
                    <Link
                      href="/notifications"
                      className="text-xs text-primary font-bold hover:underline"
                      onClick={() => setNotificationsOpen(false)}
                    >
                      All Alerts ({unreadCount})
                    </Link>
                  </div>
                  <div className="flex flex-col gap-2 max-h-72 overflow-y-auto">
                    {notifications.map((n) => (
                      <div
                        key={n.id}
                        className={`p-2.5 border rounded-lg flex flex-col gap-1.5 ${
                          n.is_read ? "bg-slate-50 border-slate-100" : "bg-white border-slate-200"
                        }`}
                      >
                        <div className="flex justify-between items-center">
                          <span
                            className={`text-[10px] font-bold px-1.5 py-0.5 rounded uppercase ${
                              n.type === "critical"
                                ? "bg-red-50 text-red-700"
                                : n.type === "return"
                                  ? "bg-amber-50 text-amber-700"
                                  : n.type === "system"
                                    ? "bg-slate-100 text-slate-600"
                                    : "bg-blue-50 text-sky-700"
                            }`}
                          >
                            {n.title}
                          </span>
                          <span className="text-[10px] text-slate-400 font-mono">{n.time}</span>
                        </div>
                        <p className="text-xs text-slate-600 line-clamp-3">{n.message}</p>
                        {(n.entity || n.link) && (
                          <div className="flex items-center justify-between pt-1 border-t border-slate-100 mt-0.5">
                            {n.entity && (
                              <span className="text-[10px] font-mono bg-slate-100 text-slate-500 px-2 py-0.5 rounded">
                                {n.entity}
                              </span>
                            )}
                            {n.link && (
                              <Link
                                href={n.link}
                                onClick={() => setNotificationsOpen(false)}
                                className="text-[10px] font-bold text-primary hover:underline ml-auto"
                              >
                                {n.entity_label ?? "View"} →
                              </Link>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Profile Avatar with popover */}
            <div
              className="relative flex items-center gap-3 border-l border-outline-variant pl-4 py-1"
              ref={avatarRef}
            >
              {/* <div className="text-right hidden md:block">
                <p className="font-semibold text-sm text-on-surface leading-none">{userName.split(" ")[0]}</p>
                <p className="text-[10px] text-slate-400 font-bold bg-slate-100 px-2.5 py-0.5 rounded-full mt-1 inline-block border border-slate-200">
                  {userRole}
                </p>
              </div> */}
              <button
                onClick={() => setAvatarMenuOpen((v) => !v)}
                className="w-10 h-10 rounded-full bg-primary-container cursor-pointer text-on-primary flex items-center justify-center font-bold border-2 border-primary font-mono text-sm shadow-sm select-none hover:opacity-80 transition-opacity focus:outline-none focus:ring-2 focus:ring-primary"
                aria-label="Open profile menu"
              >
                {userName
                  .split(" ")
                  .map((w) => w[0])
                  .join("")
                  .slice(0, 2)
                  .toUpperCase()}
              </button>

              {/* Avatar popover */}
              {avatarMenuOpen && (
                <div className="absolute right-0 top-12 w-64 bg-white border border-outline-variant rounded-xl shadow-lg z-50 overflow-hidden">
                  {/* Header */}
                  <div className="px-4 py-3 border-b border-slate-100 bg-slate-50">
                    <p className="font-bold text-sm text-[#1E293B] truncate">{userName}</p>
                    <p className="text-[10px] font-bold text-slate-400 mt-0.5">{userRole}</p>
                  </div>
                  {/* Actions */}
                  <div className="py-1">
                    <Link
                      href="/profile"
                      onClick={() => setAvatarMenuOpen(false)}
                      className="flex items-center gap-3 px-4 py-3 text-sm text-slate-700 hover:bg-slate-50 transition-colors font-medium"
                    >
                      <User className="w-4 h-4 text-slate-500" />
                      My Profile
                    </Link>
                    <div className="border-t border-slate-100 my-1" />
                    <button
                      onClick={() => {
                        setAvatarMenuOpen(false);
                        handleLogout();
                      }}
                      className="flex items-center gap-3 px-4 py-3 text-sm text-rose-600 hover:bg-rose-50 transition-colors font-medium w-full text-left"
                    >
                      <LogOut className="w-4 h-4" />
                      Sign Out
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Actual Dynamic Workspace */}
        <main className="flex-1 min-w-0 p-5 md:p-8 max-w-[1400px] w-full mx-auto">{children}</main>
      </div>

      {supportOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 px-4">
          <div className="w-full max-w-md rounded-xl border border-outline-variant bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-outline-variant px-5 py-4">
              <div>
                <h3 className="text-base font-bold text-on-surface">Log a support issue</h3>
              </div>
              <button
                onClick={() => setSupportOpen(false)}
                className="rounded-full p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
                aria-label="Close support request dialog"
                type="button"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleSupportSubmit} className="flex flex-col gap-4 px-5 py-5">
              {supportError && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-800">
                  {supportError}
                </div>
              )}
              {supportSuccess && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs font-semibold text-emerald-800">
                  {supportSuccess}
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <label
                  className="text-xs font-bold uppercase tracking-wider text-slate-600"
                  htmlFor="support-name"
                >
                  Name
                </label>
                <input
                  id="support-name"
                  className="w-full rounded-lg border border-outline-variant bg-white px-3 py-2.5 text-sm text-on-surface transition-all placeholder:text-outline-variant focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  value={supportName}
                  onChange={(e) => setSupportName(e.target.value)}
                  placeholder="Your name"
                  required
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  className="text-xs font-bold uppercase tracking-wider text-slate-600"
                  htmlFor="support-issue"
                >
                  Issue
                </label>
                <textarea
                  id="support-issue"
                  className="min-h-32 w-full resize-y rounded-lg border border-outline-variant bg-white px-3 py-2.5 text-sm text-on-surface transition-all placeholder:text-outline-variant focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                  value={supportIssue}
                  onChange={(e) => setSupportIssue(e.target.value)}
                  placeholder="Describe the issue you need support with"
                  required
                />
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setSupportOpen(false)}
                  className="rounded-lg border border-outline-variant px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={supportSubmitting}
                  className="rounded-lg bg-[#0F766E] px-4 py-2 text-sm font-bold text-white hover:bg-primary disabled:cursor-not-allowed disabled:opacity-70"
                >
                  {supportSubmitting ? "Sending..." : "Send issue"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Mobile Drawer Slide-out */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 bg-[#0b1c30]/60 z-50 flex lg:hidden">
          <div className="w-[260px] bg-[#1E293B] text-slate-100 flex flex-col p-4 animate-slide-in">
            <div className="flex justify-between items-center mb-6 border-b border-white/10 pb-4">
              <div className="flex items-center gap-2">
                <Warehouse className="text-teal-400 w-6 h-6" />
                <span className="font-bold text-lg text-white">Harvest WMS</span>
              </div>
              <button
                onClick={() => setMobileMenuOpen(false)}
                className="p-1 hover:bg-slate-800 rounded-lg text-slate-300"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="no-scrollbar flex-1 flex flex-col gap-1 overflow-y-auto">
              {menuItems.map((item) => {
                const Icon = item.icon;
                const isActive = pathname === item.href;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={() => setMobileMenuOpen(false)}
                    className={`flex items-center gap-3.5 py-2.5 px-4 text-sm font-semibold rounded transition-all ${
                      isActive
                        ? "bg-primary text-white border-l-4 border-teal-400"
                        : "text-slate-300 opacity-80 hover:opacity-100 hover:bg-slate-800"
                    }`}
                  >
                    <Icon className="w-5 h-5" />
                    {item.label}
                  </Link>
                );
              })}
            </nav>
            <div className="border-t border-white/10 pt-4 mt-auto flex flex-col gap-1">
              <Link
                href="/profile"
                onClick={() => setMobileMenuOpen(false)}
                className="flex items-center gap-3.5 py-2.5 px-4 text-sm text-slate-300 opacity-80 hover:opacity-100 hover:bg-slate-800 rounded transition-all font-semibold"
              >
                <User className="w-5 h-5" />
                My Profile
              </Link>
              <button
                onClick={() => {
                  setMobileMenuOpen(false);
                  handleLogout();
                }}
                className="flex items-center gap-3.5 py-2.5 px-4 w-full text-sm text-rose-300 hover:bg-slate-800 rounded transition-all font-semibold"
              >
                <LogOut className="w-5 h-5" />
                Sign Out
              </button>
            </div>
          </div>
          <div className="flex-1" onClick={() => setMobileMenuOpen(false)}></div>
        </div>
      )}
    </div>
  );
}
