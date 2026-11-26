export interface Party {
  name: string;
  address: string[];
  vat_id?: string;
}

export interface LineItem {
  description: string;
  quantity: number;
  /** Price per unit in EUR. */
  unit_price: number;
}

export interface Invoice {
  number: string;
  issue_date: string;
  due_date: string;
  currency: 'EUR';
  /** For example 0.19 for 19 %. */
  vat_rate: number;
  seller: Party;
  buyer: Party;
  items: LineItem[];
}
