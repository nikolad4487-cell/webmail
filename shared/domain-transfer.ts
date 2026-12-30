export type DomainTransferInput={name:string;fromOrg:number;org:number};
export type DomainTransferPlan=DomainTransferInput&{
  fromName:string;toName:string;token:string;
  users:{id:number;name:string;email:string;role:string}[];
  mailboxes:{id:number;address:string}[];
  schools:{id:number;name:string}[];
  aliases:number;senders:number;blockers:string[];
};
