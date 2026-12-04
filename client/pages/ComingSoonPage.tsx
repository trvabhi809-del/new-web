import { Clock3 } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { FleetLayout } from "./Index";

type ComingSoonPageProps = {
  title: string;
  onSignOut: () => void;
};

export default function ComingSoonPage({ title, onSignOut }: ComingSoonPageProps) {
  const [searchParams] = useSearchParams();
  const vehicleNumber = searchParams.get("vehicleNumber");
  return (
    <FleetLayout onSignOut={onSignOut} activeNav={title}>
      <div className="coming-soon-page">
        <section className="coming-soon-card">
          <span className="coming-soon-icon"><Clock3 size={25} /></span>
          <span className="coming-soon-eyebrow">Fleet workspace</span>
          <h1>{title}</h1>
          <p>{title === "Fuel Graph" && vehicleNumber ? `Fuel history for ${vehicleNumber} is being prepared and will be available soon.` : "This section is being prepared and will be available soon."}</p>
        </section>
      </div>
    </FleetLayout>
  );
}
