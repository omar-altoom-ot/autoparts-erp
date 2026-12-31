// Read-only display calculation in the same integer milliunits used by the API.
export const includedPrice=(price,taxBps)=>price+Number((BigInt(price)*BigInt(taxBps)+5000n)/10000n);
