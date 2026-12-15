import { LineChart } from 'lucide-react';
import { FeedReference } from './FeedReference';
import styles from './feed-reference.module.css';

export default function DocsDatafeeds() {
  return (
    <div className="fade-in">
      <div className={styles.eyebrow}>
        <LineChart size={15} color="var(--neo-green)" aria-hidden />
        Core service
      </div>
      <h1>Datafeeds</h1>
      <p>
        Read a price from the Neo N3 DataFeed contract. Choose a pair to find its storage key, unit
        and read examples. Open feed status to check the latest update.
      </p>
      <FeedReference />

      <h2>Reading the result</h2>
      <p>
        Pass the full key, including the provider prefix, to <code>getLatest</code>. The record
        contains the pair, round ID, price, timestamp, attestation hash and source set ID, in that
        order. A missing pair returns a zero timestamp. Reject missing, future or stale records
        before using the price. Choose a maximum age in seconds that fits the market and your use
        case.
      </p>
      <p>
        Divide the integer at index 2 by <strong>1,000,000</strong> in the quoted unit. For example,{' '}
        <code>12500000</code> means $12.50 for NEO/USD. Wheat, corn and soybean futures use US cents
        per bushel, even though their keys end in <code>-USD</code>. Check the pair description
        before converting to dollars.
      </p>

      <h2>How prices reach the chain</h2>
      <p>
        A dedicated DataFeed CVM processes quotes separately from Oracle callbacks. Consumers read
        the last published record directly from storage.
      </p>
      <ol>
        <li>The scheduler starts a cycle and the publisher collects provider quotes.</li>
        <li>
          The publisher compares scaled prices with stored values. The default change threshold is
          0.1%. A heartbeat can also refresh an unchanged price after 30 minutes.
        </li>
        <li>
          The relayer writes qualifying records using <code>updateFeed</code> or a batch{' '}
          <code>updateFeeds</code> call. Timing depends on configuration and confirmation.
        </li>
      </ol>
    </div>
  );
}
