export function ResolverScope({ showOrigin = false }: { showOrigin?: boolean }) {
  return (
    <p>
      The resolver uses the network configured for this Services deployment, even when you select
      another network in the menu. The Web API accepts <code>did</code> and optional{' '}
      <code>format</code> only.
      {showOrigin && (
        <>
          {' '}
          Set <code>SERVICES_ORIGIN</code> to the Services website origin, for example{' '}
          <code>http://localhost:3000</code> for a local deployment.
        </>
      )}
    </p>
  );
}
