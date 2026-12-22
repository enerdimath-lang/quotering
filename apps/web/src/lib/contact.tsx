/** A phone number that opens the phone app. */
export function PhoneLink({ phone }: { phone: string }) {
  return (
    <a className="qr-link" href={`tel:${phone}`}>
      {phone}
    </a>
  );
}

/** An address that opens in the device's map, for finding the way there. */
export function AddressLink({ address }: { address: string }) {
  return (
    <a
      className="qr-link"
      href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`}
      target="_blank"
      rel="noreferrer"
    >
      {address}
    </a>
  );
}
