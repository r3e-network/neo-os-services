import type { OracleState } from '@/lib/dashboard-types';
import type { RuntimeStatus } from './oracleReadiness';

type Props = {
  title: string;
  description: string;
  state: OracleState | null;
  status: RuntimeStatus;
  accent: string;
  retry: () => void;
};

export function WorkflowHeader({ title, description, state, status, accent, retry }: Props) {
  const ready = status.level === 'ready';
  return (
    <header className="workflow-heading">
      <div>
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      <div role="status" className="workflow-fee">
        <small>{ready ? 'Request fee' : 'Oracle status'}</small>
        <strong style={{ color: ready ? 'var(--text-primary)' : accent }}>
          {ready ? state?.request_fee_display : status.label}
        </strong>
        {ready && state?.observed_at && (
          <div className="workflow-fee-check">
            <time dateTime={state.observed_at} title={state.observed_at}>
              Checked {state.observed_at.slice(11, 19)} UTC
            </time>
            <button type="button" className="workflow-retry" onClick={retry}>
              Refresh fee
            </button>
          </div>
        )}
        {!ready && status.level !== 'loading' && (
          <button type="button" className="workflow-retry" onClick={retry}>
            Retry status
          </button>
        )}
      </div>
    </header>
  );
}
