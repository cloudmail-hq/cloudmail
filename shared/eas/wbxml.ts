/**
 * WBXML codec for Exchange ActiveSync (EAS).
 *
 * ActiveSync clients and servers exchange XML documents encoded as WBXML
 * (WAP Binary XML) with Microsoft's code pages: one page per XML namespace,
 * one byte per tag. `decodeWbxml` turns a request body into a small tree of
 * `EasNode`s and `encodeWbxml` turns a response tree into bytes. Only web
 * standard APIs are used (Uint8Array, TextEncoder, TextDecoder), so the same
 * code runs in the Worker and in tests.
 *
 * The subset is the one [MS-ASWBXML] section 2.1.3 names: tag tokens, code
 * pages, inline strings and opaque data. String tables, entities, processing
 * instructions, attributes, literal tags and extension tokens are not part of
 * ActiveSync, and the decoder rejects them.
 *
 * Token tables: every tag name and token value below was taken from the
 * [MS-ASWBXML] code page sections (the URL is above each page), then checked
 * by number against Z-Push's table. The names are the specification's, so a
 * tag is written "Namespace:Name" exactly as the protocol documents spell it,
 * for example "AirSync:SyncKey" or "FolderHierarchy:FolderSync".
 *
 * The decoder reads untrusted input. It throws `WbxmlError` and nothing else
 * for a malformed document, consumes at least one byte per step, and bounds
 * nesting depth and element count.
 */

/** One element. `tag` is "Namespace:Name", e.g. "AirSync:SyncKey". */
export interface EasNode {
	tag: string;
	/** Text content (WBXML STR_I). */
	text?: string;
	/** Opaque content (WBXML OPAQUE), e.g. ComposeMail:Mime. */
	opaque?: Uint8Array;
	children?: EasNode[];
}

/** A document that cannot be decoded, or a tree that cannot be encoded. */
export class WbxmlError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WbxmlError";
	}
}

export interface WbxmlDecodeOptions {
	/** Deepest allowed nesting; the root element is depth 1. Default 32. */
	maxDepth?: number;
	/** Most elements allowed in one document. Default 100,000. */
	maxNodes?: number;
}

const DEFAULT_MAX_DEPTH = 32;
const DEFAULT_MAX_NODES = 100_000;

/**
 * The token tables: one entry per code page, `tokens` maps a tag name to its
 * token. Source: [MS-ASWBXML] section 2.1.2.1,
 * https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/bc835874-7de1-452c-abd5-de5e4709626c
 */
export const CODE_PAGES: ReadonlyArray<{ page: number; namespace: string; tokens: Readonly<Record<string, number>> }> = [
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/a4b75c96-c8e3-4dc4-867a-ef7b190313cc
		page: 0,
		namespace: "AirSync",
		tokens: {
			Sync: 0x05,
			Responses: 0x06,
			Add: 0x07,
			Change: 0x08,
			Delete: 0x09,
			Fetch: 0x0a,
			SyncKey: 0x0b,
			ClientId: 0x0c,
			ServerId: 0x0d,
			Status: 0x0e,
			Collection: 0x0f,
			Class: 0x10,
			CollectionId: 0x12,
			GetChanges: 0x13,
			MoreAvailable: 0x14,
			WindowSize: 0x15,
			Commands: 0x16,
			Options: 0x17,
			FilterType: 0x18,
			Truncation: 0x19,
			Conflict: 0x1b,
			Collections: 0x1c,
			ApplicationData: 0x1d,
			DeletesAsMoves: 0x1e,
			Supported: 0x20,
			SoftDelete: 0x21,
			MIMESupport: 0x22,
			MIMETruncation: 0x23,
			Wait: 0x24,
			Limit: 0x25,
			Partial: 0x26,
			ConversationMode: 0x27,
			MaxItems: 0x28,
			HeartbeatInterval: 0x29,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/8dceebdf-3d96-4e45-a150-6a09a0dd6be8
		page: 1,
		namespace: "Contacts",
		tokens: {
			Anniversary: 0x05,
			AssistantName: 0x06,
			AssistantPhoneNumber: 0x07,
			Birthday: 0x08,
			Body: 0x09,
			BodySize: 0x0a,
			BodyTruncated: 0x0b,
			Business2PhoneNumber: 0x0c,
			BusinessAddressCity: 0x0d,
			BusinessAddressCountry: 0x0e,
			BusinessAddressPostalCode: 0x0f,
			BusinessAddressState: 0x10,
			BusinessAddressStreet: 0x11,
			BusinessFaxNumber: 0x12,
			BusinessPhoneNumber: 0x13,
			CarPhoneNumber: 0x14,
			Categories: 0x15,
			Category: 0x16,
			Children: 0x17,
			Child: 0x18,
			CompanyName: 0x19,
			Department: 0x1a,
			Email1Address: 0x1b,
			Email2Address: 0x1c,
			Email3Address: 0x1d,
			FileAs: 0x1e,
			FirstName: 0x1f,
			Home2PhoneNumber: 0x20,
			HomeAddressCity: 0x21,
			HomeAddressCountry: 0x22,
			HomeAddressPostalCode: 0x23,
			HomeAddressState: 0x24,
			HomeAddressStreet: 0x25,
			HomeFaxNumber: 0x26,
			HomePhoneNumber: 0x27,
			JobTitle: 0x28,
			LastName: 0x29,
			MiddleName: 0x2a,
			MobilePhoneNumber: 0x2b,
			OfficeLocation: 0x2c,
			OtherAddressCity: 0x2d,
			OtherAddressCountry: 0x2e,
			OtherAddressPostalCode: 0x2f,
			OtherAddressState: 0x30,
			OtherAddressStreet: 0x31,
			PagerNumber: 0x32,
			RadioPhoneNumber: 0x33,
			Spouse: 0x34,
			Suffix: 0x35,
			Title: 0x36,
			WebPage: 0x37,
			YomiCompanyName: 0x38,
			YomiFirstName: 0x39,
			YomiLastName: 0x3a,
			Picture: 0x3c,
			Alias: 0x3d,
			WeightedRank: 0x3e,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/06f4ff28-ac7b-4c56-a9e2-6eb33dc55c83
		page: 2,
		namespace: "Email",
		tokens: {
			Attachment: 0x05,
			Attachments: 0x06,
			AttName: 0x07,
			AttSize: 0x08,
			// Spelled with a zero in [MS-ASWBXML]. Protocol 2.5 only; other implementations call it AttOid.
			Att0id: 0x09,
			AttMethod: 0x0a,
			Body: 0x0c,
			BodySize: 0x0d,
			BodyTruncated: 0x0e,
			DateReceived: 0x0f,
			DisplayName: 0x10,
			DisplayTo: 0x11,
			Importance: 0x12,
			MessageClass: 0x13,
			Subject: 0x14,
			Read: 0x15,
			To: 0x16,
			Cc: 0x17,
			From: 0x18,
			ReplyTo: 0x19,
			AllDayEvent: 0x1a,
			Categories: 0x1b,
			Category: 0x1c,
			DtStamp: 0x1d,
			EndTime: 0x1e,
			InstanceType: 0x1f,
			BusyStatus: 0x20,
			Location: 0x21,
			MeetingRequest: 0x22,
			Organizer: 0x23,
			RecurrenceId: 0x24,
			Reminder: 0x25,
			ResponseRequested: 0x26,
			Recurrences: 0x27,
			Recurrence: 0x28,
			Type: 0x29,
			Until: 0x2a,
			Occurrences: 0x2b,
			Interval: 0x2c,
			DayOfWeek: 0x2d,
			DayOfMonth: 0x2e,
			WeekOfMonth: 0x2f,
			MonthOfYear: 0x30,
			StartTime: 0x31,
			Sensitivity: 0x32,
			TimeZone: 0x33,
			GlobalObjId: 0x34,
			ThreadTopic: 0x35,
			MIMEData: 0x36,
			MIMETruncated: 0x37,
			MIMESize: 0x38,
			InternetCPID: 0x39,
			Flag: 0x3a,
			Status: 0x3b,
			ContentClass: 0x3c,
			FlagType: 0x3d,
			CompleteTime: 0x3e,
			DisallowNewTimeProposal: 0x3f,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/b92fe980-de17-4073-95d9-fd0429555bab
		page: 3,
		namespace: "AirNotify",
		// "WBXML code page 3 is no longer in use." The page number stays reserved, with no tokens.
		tokens: {},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/19342c17-b573-48b4-85c6-ffedcddf910a
		page: 4,
		namespace: "Calendar",
		tokens: {
			Timezone: 0x05,
			AllDayEvent: 0x06,
			Attendees: 0x07,
			Attendee: 0x08,
			Email: 0x09,
			Name: 0x0a,
			Body: 0x0b,
			BodyTruncated: 0x0c,
			BusyStatus: 0x0d,
			Categories: 0x0e,
			Category: 0x0f,
			DtStamp: 0x11,
			EndTime: 0x12,
			Exception: 0x13,
			Exceptions: 0x14,
			Deleted: 0x15,
			ExceptionStartTime: 0x16,
			Location: 0x17,
			MeetingStatus: 0x18,
			OrganizerEmail: 0x19,
			OrganizerName: 0x1a,
			Recurrence: 0x1b,
			Type: 0x1c,
			Until: 0x1d,
			Occurrences: 0x1e,
			Interval: 0x1f,
			DayOfWeek: 0x20,
			DayOfMonth: 0x21,
			WeekOfMonth: 0x22,
			MonthOfYear: 0x23,
			Reminder: 0x24,
			Sensitivity: 0x25,
			Subject: 0x26,
			StartTime: 0x27,
			UID: 0x28,
			AttendeeStatus: 0x29,
			AttendeeType: 0x2a,
			DisallowNewTimeProposal: 0x33,
			ResponseRequested: 0x34,
			AppointmentReplyTime: 0x35,
			ResponseType: 0x36,
			CalendarType: 0x37,
			IsLeapMonth: 0x38,
			FirstDayOfWeek: 0x39,
			OnlineMeetingConfLink: 0x3a,
			OnlineMeetingExternalLink: 0x3b,
			ClientUid: 0x3c,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/1b7c22a9-bd8c-40aa-a272-fd51b7739045
		page: 5,
		namespace: "Move",
		tokens: {
			MoveItems: 0x05,
			Move: 0x06,
			SrcMsgId: 0x07,
			SrcFldId: 0x08,
			DstFldId: 0x09,
			Response: 0x0a,
			Status: 0x0b,
			DstMsgId: 0x0c,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/30ef2d34-f676-4702-bdb3-e4d5537be146
		page: 6,
		namespace: "ItemEstimate",
		tokens: {
			GetItemEstimate: 0x05,
			Collections: 0x07,
			Collection: 0x08,
			Class: 0x09,
			CollectionId: 0x0a,
			Estimate: 0x0c,
			Response: 0x0d,
			Status: 0x0e,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/a052ebde-51bb-4b5c-bd23-85c41d6ae835
		page: 7,
		namespace: "FolderHierarchy",
		tokens: {
			Folders: 0x05,
			Folder: 0x06,
			DisplayName: 0x07,
			ServerId: 0x08,
			ParentId: 0x09,
			Type: 0x0a,
			Status: 0x0c,
			Changes: 0x0e,
			Add: 0x0f,
			Delete: 0x10,
			Update: 0x11,
			SyncKey: 0x12,
			FolderCreate: 0x13,
			FolderDelete: 0x14,
			FolderUpdate: 0x15,
			FolderSync: 0x16,
			Count: 0x17,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/2ec6eb75-d7a5-4208-a700-474a83d8fe38
		page: 8,
		namespace: "MeetingResponse",
		tokens: {
			CalendarId: 0x05,
			CollectionId: 0x06,
			MeetingResponse: 0x07,
			RequestId: 0x08,
			Request: 0x09,
			Result: 0x0a,
			Status: 0x0b,
			UserResponse: 0x0c,
			InstanceId: 0x0e,
			ProposedStartTime: 0x10,
			ProposedEndTime: 0x11,
			SendResponse: 0x12,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/28250c40-dae9-4d0f-85d5-bc309abca6d5
		page: 9,
		namespace: "Tasks",
		tokens: {
			Body: 0x05,
			BodySize: 0x06,
			BodyTruncated: 0x07,
			Categories: 0x08,
			Category: 0x09,
			Complete: 0x0a,
			DateCompleted: 0x0b,
			DueDate: 0x0c,
			UtcDueDate: 0x0d,
			Importance: 0x0e,
			Recurrence: 0x0f,
			Type: 0x10,
			Start: 0x11,
			Until: 0x12,
			Occurrences: 0x13,
			Interval: 0x14,
			DayOfMonth: 0x15,
			DayOfWeek: 0x16,
			WeekOfMonth: 0x17,
			MonthOfYear: 0x18,
			Regenerate: 0x19,
			DeadOccur: 0x1a,
			ReminderSet: 0x1b,
			ReminderTime: 0x1c,
			Sensitivity: 0x1d,
			StartDate: 0x1e,
			UtcStartDate: 0x1f,
			Subject: 0x20,
			OrdinalDate: 0x22,
			SubOrdinalDate: 0x23,
			CalendarType: 0x24,
			IsLeapMonth: 0x25,
			FirstDayOfWeek: 0x26,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/746ac1de-93d0-44b7-8f27-0d7c7ce4316e
		page: 10,
		namespace: "ResolveRecipients",
		tokens: {
			ResolveRecipients: 0x05,
			Response: 0x06,
			Status: 0x07,
			Type: 0x08,
			Recipient: 0x09,
			DisplayName: 0x0a,
			EmailAddress: 0x0b,
			Certificates: 0x0c,
			Certificate: 0x0d,
			MiniCertificate: 0x0e,
			Options: 0x0f,
			To: 0x10,
			CertificateRetrieval: 0x11,
			RecipientCount: 0x12,
			MaxCertificates: 0x13,
			MaxAmbiguousRecipients: 0x14,
			CertificateCount: 0x15,
			Availability: 0x16,
			StartTime: 0x17,
			EndTime: 0x18,
			MergedFreeBusy: 0x19,
			Picture: 0x1a,
			MaxSize: 0x1b,
			Data: 0x1c,
			MaxPictures: 0x1d,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/fcdb9064-d5fc-428e-86ed-b9c328f96f4c
		page: 11,
		namespace: "ValidateCert",
		tokens: {
			ValidateCert: 0x05,
			Certificates: 0x06,
			Certificate: 0x07,
			CertificateChain: 0x08,
			CheckCRL: 0x09,
			Status: 0x0a,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/8a8a25ff-57ae-47b0-a409-8fb66f729d3c
		page: 12,
		namespace: "Contacts2",
		tokens: {
			CustomerId: 0x05,
			GovernmentId: 0x06,
			IMAddress: 0x07,
			IMAddress2: 0x08,
			IMAddress3: 0x09,
			ManagerName: 0x0a,
			CompanyMainPhone: 0x0b,
			AccountName: 0x0c,
			NickName: 0x0d,
			MMS: 0x0e,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/30281619-a8c2-4dfb-9f10-8c59dda83e6f
		page: 13,
		namespace: "Ping",
		tokens: {
			Ping: 0x05,
			Status: 0x07,
			HeartbeatInterval: 0x08,
			Folders: 0x09,
			Folder: 0x0a,
			Id: 0x0b,
			Class: 0x0c,
			MaxFolders: 0x0d,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/b8df45bc-802d-4944-8ca5-09e9244c0969
		page: 14,
		namespace: "Provision",
		tokens: {
			Provision: 0x05,
			Policies: 0x06,
			Policy: 0x07,
			PolicyType: 0x08,
			PolicyKey: 0x09,
			Data: 0x0a,
			Status: 0x0b,
			RemoteWipe: 0x0c,
			EASProvisionDoc: 0x0d,
			DevicePasswordEnabled: 0x0e,
			AlphanumericDevicePasswordRequired: 0x0f,
			RequireStorageCardEncryption: 0x10,
			PasswordRecoveryEnabled: 0x11,
			AttachmentsEnabled: 0x13,
			MinDevicePasswordLength: 0x14,
			MaxInactivityTimeDeviceLock: 0x15,
			MaxDevicePasswordFailedAttempts: 0x16,
			MaxAttachmentSize: 0x17,
			AllowSimpleDevicePassword: 0x18,
			DevicePasswordExpiration: 0x19,
			DevicePasswordHistory: 0x1a,
			AllowStorageCard: 0x1b,
			AllowCamera: 0x1c,
			RequireDeviceEncryption: 0x1d,
			AllowUnsignedApplications: 0x1e,
			AllowUnsignedInstallationPackages: 0x1f,
			MinDevicePasswordComplexCharacters: 0x20,
			AllowWiFi: 0x21,
			AllowTextMessaging: 0x22,
			AllowPOPIMAPEmail: 0x23,
			AllowBluetooth: 0x24,
			AllowIrDA: 0x25,
			RequireManualSyncWhenRoaming: 0x26,
			AllowDesktopSync: 0x27,
			MaxCalendarAgeFilter: 0x28,
			AllowHTMLEmail: 0x29,
			MaxEmailAgeFilter: 0x2a,
			MaxEmailBodyTruncationSize: 0x2b,
			MaxEmailHTMLBodyTruncationSize: 0x2c,
			RequireSignedSMIMEMessages: 0x2d,
			RequireEncryptedSMIMEMessages: 0x2e,
			RequireSignedSMIMEAlgorithm: 0x2f,
			RequireEncryptionSMIMEAlgorithm: 0x30,
			AllowSMIMEEncryptionAlgorithmNegotiation: 0x31,
			AllowSMIMESoftCerts: 0x32,
			AllowBrowser: 0x33,
			AllowConsumerEmail: 0x34,
			AllowRemoteDesktop: 0x35,
			AllowInternetSharing: 0x36,
			UnapprovedInROMApplicationList: 0x37,
			ApplicationName: 0x38,
			ApprovedApplicationList: 0x39,
			Hash: 0x3a,
			AccountOnlyRemoteWipe: 0x3b,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/9adb271e-3d9a-4052-ad9f-469035d3ee76
		page: 15,
		namespace: "Search",
		tokens: {
			Search: 0x05,
			Store: 0x07,
			Name: 0x08,
			Query: 0x09,
			Options: 0x0a,
			Range: 0x0b,
			Status: 0x0c,
			Response: 0x0d,
			Result: 0x0e,
			Properties: 0x0f,
			Total: 0x10,
			EqualTo: 0x11,
			Value: 0x12,
			And: 0x13,
			Or: 0x14,
			FreeText: 0x15,
			DeepTraversal: 0x17,
			LongId: 0x18,
			RebuildResults: 0x19,
			LessThan: 0x1a,
			GreaterThan: 0x1b,
			UserName: 0x1e,
			Password: 0x1f,
			ConversationId: 0x20,
			Picture: 0x21,
			MaxSize: 0x22,
			MaxPictures: 0x23,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/47fb308b-b172-41df-bf41-41f4eefb3d34
		page: 16,
		namespace: "GAL",
		tokens: {
			DisplayName: 0x05,
			Phone: 0x06,
			Office: 0x07,
			Title: 0x08,
			Company: 0x09,
			Alias: 0x0a,
			FirstName: 0x0b,
			LastName: 0x0c,
			HomePhone: 0x0d,
			MobilePhone: 0x0e,
			EmailAddress: 0x0f,
			Picture: 0x10,
			Status: 0x11,
			Data: 0x12,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/aa548cbc-b15f-4dc1-8bda-82b35d9d41c4
		page: 17,
		namespace: "AirSyncBase",
		tokens: {
			BodyPreference: 0x05,
			Type: 0x06,
			TruncationSize: 0x07,
			AllOrNone: 0x08,
			Body: 0x0a,
			Data: 0x0b,
			EstimatedDataSize: 0x0c,
			Truncated: 0x0d,
			Attachments: 0x0e,
			Attachment: 0x0f,
			DisplayName: 0x10,
			FileReference: 0x11,
			Method: 0x12,
			ContentId: 0x13,
			ContentLocation: 0x14,
			IsInline: 0x15,
			NativeBodyType: 0x16,
			ContentType: 0x17,
			Preview: 0x18,
			BodyPartPreference: 0x19,
			BodyPart: 0x1a,
			Status: 0x1b,
			Add: 0x1c,
			Delete: 0x1d,
			ClientId: 0x1e,
			Content: 0x1f,
			Location: 0x20,
			Annotation: 0x21,
			Street: 0x22,
			City: 0x23,
			State: 0x24,
			Country: 0x25,
			PostalCode: 0x26,
			Latitude: 0x27,
			Longitude: 0x28,
			Accuracy: 0x29,
			Altitude: 0x2a,
			AltitudeAccuracy: 0x2b,
			LocationUri: 0x2c,
			InstanceId: 0x2d,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/c505e0af-80f1-4058-b90f-364103483d7d
		page: 18,
		namespace: "Settings",
		tokens: {
			Settings: 0x05,
			Status: 0x06,
			Get: 0x07,
			Set: 0x08,
			Oof: 0x09,
			OofState: 0x0a,
			StartTime: 0x0b,
			EndTime: 0x0c,
			OofMessage: 0x0d,
			AppliesToInternal: 0x0e,
			AppliesToExternalKnown: 0x0f,
			AppliesToExternalUnknown: 0x10,
			Enabled: 0x11,
			ReplyMessage: 0x12,
			BodyType: 0x13,
			DevicePassword: 0x14,
			Password: 0x15,
			DeviceInformation: 0x16,
			Model: 0x17,
			IMEI: 0x18,
			FriendlyName: 0x19,
			OS: 0x1a,
			OSLanguage: 0x1b,
			PhoneNumber: 0x1c,
			UserInformation: 0x1d,
			EmailAddresses: 0x1e,
			SMTPAddress: 0x1f,
			UserAgent: 0x20,
			EnableOutboundSMS: 0x21,
			MobileOperator: 0x22,
			PrimarySmtpAddress: 0x23,
			Accounts: 0x24,
			Account: 0x25,
			AccountId: 0x26,
			AccountName: 0x27,
			UserDisplayName: 0x28,
			SendDisabled: 0x29,
			RightsManagementInformation: 0x2b,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/b571c120-4358-4d8c-a451-4436aaf9d506
		page: 19,
		namespace: "DocumentLibrary",
		tokens: {
			LinkId: 0x05,
			DisplayName: 0x06,
			IsFolder: 0x07,
			CreationDate: 0x08,
			LastModifiedDate: 0x09,
			IsHidden: 0x0a,
			ContentLength: 0x0b,
			ContentType: 0x0c,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/f48009c2-2183-4756-8bcf-7baaa34563dd
		page: 20,
		namespace: "ItemOperations",
		tokens: {
			ItemOperations: 0x05,
			Fetch: 0x06,
			Store: 0x07,
			Options: 0x08,
			Range: 0x09,
			Total: 0x0a,
			Properties: 0x0b,
			Data: 0x0c,
			Status: 0x0d,
			Response: 0x0e,
			Version: 0x0f,
			Schema: 0x10,
			Part: 0x11,
			EmptyFolderContents: 0x12,
			DeleteSubFolders: 0x13,
			UserName: 0x14,
			Password: 0x15,
			Move: 0x16,
			DstFldId: 0x17,
			ConversationId: 0x18,
			MoveAlways: 0x19,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/7dda525e-6471-4f2e-b27c-a13f85aebaa1
		page: 21,
		namespace: "ComposeMail",
		tokens: {
			SendMail: 0x05,
			SmartForward: 0x06,
			SmartReply: 0x07,
			SaveInSentItems: 0x08,
			ReplaceMime: 0x09,
			Source: 0x0b,
			FolderId: 0x0c,
			ItemId: 0x0d,
			LongId: 0x0e,
			InstanceId: 0x0f,
			Mime: 0x10,
			ClientId: 0x11,
			Status: 0x12,
			AccountId: 0x13,
			Forwardees: 0x15,
			Forwardee: 0x16,
			Name: 0x17,
			Email: 0x18,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/e8f47465-cd9a-49a6-942f-57ae7e0c0e7b
		page: 22,
		namespace: "Email2",
		tokens: {
			UmCallerID: 0x05,
			UmUserNotes: 0x06,
			UmAttDuration: 0x07,
			UmAttOrder: 0x08,
			ConversationId: 0x09,
			ConversationIndex: 0x0a,
			LastVerbExecuted: 0x0b,
			LastVerbExecutionTime: 0x0c,
			ReceivedAsBcc: 0x0d,
			Sender: 0x0e,
			CalendarType: 0x0f,
			IsLeapMonth: 0x10,
			AccountId: 0x11,
			FirstDayOfWeek: 0x12,
			MeetingMessageType: 0x13,
			IsDraft: 0x15,
			Bcc: 0x16,
			Send: 0x17,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/7adae220-6822-4535-ad0d-6b08c6f3ec28
		page: 23,
		namespace: "Notes",
		tokens: {
			Subject: 0x05,
			MessageClass: 0x06,
			LastModifiedDate: 0x07,
			Categories: 0x08,
			Category: 0x09,
		},
	},
	{
		// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/d5679e0d-82ad-4dfb-8641-8e17b1286ae3
		page: 24,
		namespace: "RightsManagement",
		tokens: {
			RightsManagementSupport: 0x05,
			RightsManagementTemplates: 0x06,
			RightsManagementTemplate: 0x07,
			RightsManagementLicense: 0x08,
			EditAllowed: 0x09,
			ReplyAllowed: 0x0a,
			ReplyAllAllowed: 0x0b,
			ForwardAllowed: 0x0c,
			ModifyRecipientsAllowed: 0x0d,
			ExtractAllowed: 0x0e,
			PrintAllowed: 0x0f,
			ExportAllowed: 0x10,
			ProgrammaticAccessAllowed: 0x11,
			Owner: 0x12,
			ContentExpiryDate: 0x13,
			TemplateID: 0x14,
			TemplateName: 0x15,
			TemplateDescription: 0x16,
			ContentOwner: 0x17,
			RemoveRightsManagementProtection: 0x18,
		},
	},
];

// WBXML global tokens ([WBXML1.2] section 7). The other global tokens are rejected, see `rejectedToken`.
const SWITCH_PAGE = 0x00;
const END = 0x01;
const STR_I = 0x03;
const OPAQUE = 0xc3;
/** Set on a tag byte when the element has content. */
const WITH_CONTENT = 0x40;
/** Set on a tag byte when the element has attributes, which ActiveSync never uses. */
const WITH_ATTRIBUTES = 0x80;
const TOKEN_MASK = 0x3f;
/** Tag tokens start here; identities 0 to 4 are global tokens in every code page. */
const FIRST_TAG_TOKEN = 0x05;

const WBXML_VERSION_1_3 = 0x03;
const PUBLIC_ID_UNKNOWN = 0x01;
const CHARSET_UTF8 = 0x6a;
const CHARSET_UNKNOWN = 0x00;
const MAX_UINT32 = 0xffffffff;

/** "Namespace:Name" -> (page << 8) | token. A Map, so "AirSync:constructor" is simply absent. */
const TAG_TO_CODE = new Map<string, number>();
/** TOKEN_TO_TAG[page][token] is the "Namespace:Name" for that token, or undefined. */
const TOKEN_TO_TAG: Array<ReadonlyArray<string | undefined>> = [];
const PAGE_NAMESPACE: string[] = [];
const NAMESPACES = new Set<string>();

for (const { page, namespace, tokens } of CODE_PAGES) {
	const tags: Array<string | undefined> = new Array(TOKEN_MASK + 1).fill(undefined);
	for (const [name, token] of Object.entries(tokens)) {
		const tag = `${namespace}:${name}`;
		TAG_TO_CODE.set(tag, (page << 8) | token);
		tags[token] = tag;
	}
	TOKEN_TO_TAG[page] = tags;
	PAGE_NAMESPACE[page] = namespace;
	NAMESPACES.add(namespace);
}

const textEncoder = new TextEncoder();
// Not fatal: malformed UTF-8 becomes U+FFFD. `ignoreBOM` keeps a leading U+FEFF, so text round-trips unchanged.
const textDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

const hex = (byte: number) => `0x${byte.toString(16).toUpperCase().padStart(2, "0")}`;

// ── Encoding ───────────────────────────────────────────────────────

const SINK_BLOCK = 16 * 1024;
/** Chunks at least this long are kept by reference instead of being copied into a block. */
const SINK_BY_REFERENCE = 1024;

/**
 * Collects output and joins it once at the end, so a document of n bytes costs
 * O(n) however many pieces it is written in. Small writes share a block; large
 * ones (attachment bytes, long base64 text) are kept by reference.
 */
class ByteSink {
	private chunks: Uint8Array[] = [];
	private block = new Uint8Array(SINK_BLOCK);
	/** Start of the bytes in `block` that are not yet in `chunks`. */
	private start = 0;
	private used = 0;
	private total = 0;

	private flush(): void {
		if (this.used === this.start) return;
		this.chunks.push(this.block.subarray(this.start, this.used));
		this.total += this.used - this.start;
		this.start = this.used;
	}

	/** Make sure `size` more bytes fit in the current block. */
	private reserve(size: number): void {
		if (this.block.length - this.used >= size) return;
		this.flush();
		this.block = new Uint8Array(Math.max(SINK_BLOCK, size));
		this.start = 0;
		this.used = 0;
	}

	byte(value: number): void {
		this.reserve(1);
		this.block[this.used++] = value;
	}

	bytes(data: Uint8Array): void {
		if (data.length >= SINK_BY_REFERENCE) {
			this.flush();
			this.chunks.push(data);
			this.total += data.length;
			return;
		}
		this.reserve(data.length);
		this.block.set(data, this.used);
		this.used += data.length;
	}

	/** UTF-8 bytes of `value`, without a terminator. */
	text(value: string): void {
		if (value.length >= SINK_BY_REFERENCE) {
			this.bytes(textEncoder.encode(value));
			return;
		}
		// A UTF-16 code unit is at most 3 bytes of UTF-8.
		this.reserve(value.length * 3);
		this.used += textEncoder.encodeInto(value, this.block.subarray(this.used)).written;
	}

	/** A WBXML multi-byte integer: 7 bits per byte, high group first, 0x80 set on all but the last. */
	mbUint(value: number): void {
		const groups = [value % 128];
		for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128)) groups.unshift((rest % 128) | 0x80);
		for (const group of groups) this.byte(group);
	}

	finish(): Uint8Array<ArrayBuffer> {
		this.flush();
		const out = new Uint8Array(this.total);
		let offset = 0;
		for (const chunk of this.chunks) {
			out.set(chunk, offset);
			offset += chunk.length;
		}
		return out;
	}
}

function unknownTagMessage(tag: unknown): string {
	if (typeof tag !== "string") return `Element tag must be a string, got ${typeof tag}`;
	const colon = tag.indexOf(":");
	if (colon <= 0) return `Unknown tag "${tag}": expected "Namespace:Name"`;
	const namespace = tag.slice(0, colon);
	if (!NAMESPACES.has(namespace)) return `Unknown namespace "${namespace}" in tag "${tag}"`;
	return `Unknown tag "${tag}": the ${namespace} code page has no "${tag.slice(colon + 1)}"`;
}

function writeNode(node: EasNode, sink: ByteSink, state: { page: number }): void {
	if (node === null || typeof node !== "object") throw new WbxmlError("Cannot encode a value that is not an element");
	const code = TAG_TO_CODE.get(node.tag);
	if (code === undefined) throw new WbxmlError(unknownTagMessage(node.tag));
	const { text, opaque, children } = node;
	if (text !== undefined && typeof text !== "string") throw new WbxmlError(`<${node.tag}>: text must be a string`);
	if (opaque !== undefined && !(opaque instanceof Uint8Array)) throw new WbxmlError(`<${node.tag}>: opaque must be a Uint8Array`);
	if (children !== undefined && !Array.isArray(children)) throw new WbxmlError(`<${node.tag}>: children must be an array`);
	const hasChildren = children !== undefined && children.length > 0;
	if ((text !== undefined ? 1 : 0) + (opaque !== undefined ? 1 : 0) + (hasChildren ? 1 : 0) > 1) {
		throw new WbxmlError(`<${node.tag}> has more than one of text, opaque and children`);
	}
	if (text !== undefined && text.includes("\0")) {
		throw new WbxmlError(`<${node.tag}>: text contains a NUL character, which an inline string cannot hold`);
	}
	if (opaque !== undefined && opaque.length > MAX_UINT32) throw new WbxmlError(`<${node.tag}>: opaque content is too long`);

	const page = code >> 8;
	const token = code & TOKEN_MASK;
	if (page !== state.page) {
		sink.byte(SWITCH_PAGE);
		sink.byte(page);
		state.page = page;
	}
	if (text) {
		sink.byte(token | WITH_CONTENT);
		sink.byte(STR_I);
		sink.text(text);
		sink.byte(0x00);
	} else if (opaque && opaque.length > 0) {
		sink.byte(token | WITH_CONTENT);
		sink.byte(OPAQUE);
		sink.mbUint(opaque.length);
		sink.bytes(opaque);
	} else if (children && children.length > 0) {
		sink.byte(token | WITH_CONTENT);
		for (const item of children) writeNode(item, sink, state);
	} else {
		// Empty text, zero-length opaque and an empty children array are all
		// written as an empty element: some clients fail on an empty inline
		// string, and the meaning is the same.
		sink.byte(token);
		return;
	}
	sink.byte(END);
}

/**
 * Encode a tree as WBXML 1.3, UTF-8, with no string table.
 *
 * Throws `WbxmlError` for an unknown tag or namespace, for a node with more
 * than one of text / opaque / non-empty children, and for text that contains
 * a NUL character.
 */
export function encodeWbxml(root: EasNode): Uint8Array<ArrayBuffer> {
	const sink = new ByteSink();
	sink.byte(WBXML_VERSION_1_3);
	sink.byte(PUBLIC_ID_UNKNOWN);
	sink.byte(CHARSET_UTF8);
	sink.byte(0x00); // string table length
	writeNode(root, sink, { page: 0 });
	return sink.finish();
}

// ── Decoding ───────────────────────────────────────────────────────

/** An element whose END has not been read yet. */
interface OpenElement {
	tag: string;
	children: EasNode[];
	/** Raw STR_I and OPAQUE chunks, in document order. */
	parts: Uint8Array[];
	/** True when at least one chunk was OPAQUE. */
	opaque: boolean;
}

/** Why a global token other than SWITCH_PAGE, END, STR_I and OPAQUE is refused, or undefined for a tag byte. */
function rejectedToken(byte: number): string | undefined {
	if ((byte & TOKEN_MASK) >= FIRST_TAG_TOKEN) {
		return byte & WITH_ATTRIBUTES ? `tag ${hex(byte)} has attributes, which ActiveSync does not use` : undefined;
	}
	switch (byte) {
		case 0x02:
			return "ENTITY token is not supported";
		case 0x43:
			return "processing instruction (PI) token is not supported";
		case 0x83:
			return "STR_T token refers to the string table, which is not supported";
		case 0x04:
		case 0x44:
		case 0x84:
		case 0xc4:
			return `LITERAL token ${hex(byte)} refers to the string table, which is not supported`;
		default:
			// 0x40-0x42 EXT_I_*, 0x80-0x82 EXT_T_*, 0xC0-0xC2 EXT_*
			return `extension token ${hex(byte)} is not supported`;
	}
}

function isXmlWhitespace(bytes: Uint8Array): boolean {
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return false;
	}
	return true;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0];
	let total = 0;
	for (const part of parts) total += part.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/** Turn a closed element into a node. Returns a message instead when its content is not allowed. */
function closeElement(open: OpenElement): EasNode | string {
	const node: EasNode = { tag: open.tag };
	if (open.children.length > 0) {
		// Whitespace between child elements is dropped. Anything else next to children is refused.
		if (open.opaque) return `<${open.tag}> mixes opaque data with child elements`;
		for (const part of open.parts) {
			if (!isXmlWhitespace(part)) return `<${open.tag}> mixes text with child elements`;
		}
		node.children = open.children;
	} else if (open.opaque) {
		// Text chunks next to an opaque chunk are already UTF-8 bytes.
		node.opaque = concatBytes(open.parts);
	} else if (open.parts.length > 0) {
		// Joined before decoding, so a character split across two chunks survives.
		node.text = textDecoder.decode(concatBytes(open.parts));
	}
	return node;
}

/**
 * Decode a WBXML document into a tree.
 *
 * `opaque` values are views into `bytes`, not copies, so a large message body
 * is not duplicated; do not change `bytes` while the tree is in use.
 *
 * Throws `WbxmlError`, and only `WbxmlError`, for input that is not a
 * well-formed ActiveSync document.
 */
export function decodeWbxml(bytes: Uint8Array, options: WbxmlDecodeOptions = {}): EasNode {
	if (!(bytes instanceof Uint8Array)) throw new WbxmlError("WBXML input must be a Uint8Array");
	const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
	const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
	const end = bytes.length;
	if (end === 0) throw new WbxmlError("WBXML body is empty");

	let pos = 0;
	const error = (message: string, at: number) => new WbxmlError(`Invalid WBXML at byte ${at}: ${message}`);
	/** A multi-byte integer of at most 5 bytes that fits in 32 bits. */
	const readMbUint = (what: string): number => {
		const at = pos;
		let value = 0;
		for (let i = 0; i < 5; i++) {
			if (pos >= end) throw error(`truncated ${what}`, at);
			const b = bytes[pos++];
			value = value * 128 + (b & 0x7f);
			if ((b & 0x80) === 0) {
				if (value > MAX_UINT32) throw error(`${what} does not fit in 32 bits`, at);
				return value;
			}
		}
		throw error(`${what} is longer than 5 bytes`, at);
	};

	// Header: version, public identifier, charset, string table.
	const version = bytes[pos++];
	if (version < 0x01 || version > 0x03) throw error(`unsupported WBXML version byte ${hex(version)}`, 0);
	if (readMbUint("public identifier") === 0) readMbUint("public identifier string table index");
	const charsetAt = pos;
	const charset = readMbUint("charset");
	if (charset !== CHARSET_UTF8 && charset !== CHARSET_UNKNOWN) throw error(`unsupported charset ${charset}, only UTF-8 (106) is accepted`, charsetAt);
	const tableAt = pos;
	const tableLength = readMbUint("string table length");
	if (tableLength > end - pos) throw error("truncated string table", tableAt);
	// ActiveSync does not use the string table. Its bytes are skipped, and every token that would read it is refused below.
	pos += tableLength;

	// Body: a loop over tokens with an explicit stack, so depth never costs call stack.
	const stack: OpenElement[] = [];
	let root: EasNode | undefined;
	let page = 0;
	let tags = TOKEN_TO_TAG[0];
	let nodes = 0;

	while (pos < end) {
		const at = pos;
		const b = bytes[pos++];
		if (root !== undefined) {
			const isTag = (b & TOKEN_MASK) >= FIRST_TAG_TOKEN;
			throw error(isTag ? "more than one root element" : "trailing bytes after the root element", at);
		}

		if (b === SWITCH_PAGE) {
			if (pos >= end) throw error("truncated SWITCH_PAGE", at);
			const next = bytes[pos++];
			const table = TOKEN_TO_TAG[next];
			if (table === undefined) throw error(`unknown code page ${next}`, at);
			page = next;
			tags = table;
			continue;
		}

		if (b === END) {
			const open = stack.pop();
			if (open === undefined) throw error("END without an open element", at);
			const node = closeElement(open);
			if (typeof node === "string") throw error(node, at);
			const parent = stack[stack.length - 1];
			if (parent === undefined) root = node;
			else parent.children.push(node);
			continue;
		}

		if (b === STR_I || b === OPAQUE) {
			const open = stack[stack.length - 1];
			if (open === undefined) throw error(`${b === STR_I ? "inline string" : "opaque data"} outside an element`, at);
			if (b === STR_I) {
				const terminator = bytes.indexOf(0x00, pos);
				if (terminator === -1) throw error("inline string has no terminator", at);
				open.parts.push(bytes.subarray(pos, terminator));
				pos = terminator + 1;
			} else {
				const length = readMbUint("opaque length");
				if (length > end - pos) throw error(`opaque data of ${length} bytes runs past the end of the input`, at);
				open.parts.push(bytes.subarray(pos, pos + length));
				open.opaque = true;
				pos += length;
			}
			continue;
		}

		const rejected = rejectedToken(b);
		if (rejected !== undefined) throw error(rejected, at);

		const tag = tags[b & TOKEN_MASK];
		if (tag === undefined) {
			throw error(`unknown token ${hex(b & TOKEN_MASK)} in code page ${page} (${PAGE_NAMESPACE[page]})`, at);
		}
		nodes += 1;
		if (nodes > maxNodes) throw error(`more than ${maxNodes} elements`, at);
		if (stack.length >= maxDepth) throw error(`elements nested deeper than ${maxDepth}`, at);
		if (b & WITH_CONTENT) {
			stack.push({ tag, children: [], parts: [], opaque: false });
		} else {
			const parent = stack[stack.length - 1];
			if (parent === undefined) root = { tag };
			else parent.children.push({ tag });
		}
	}

	if (stack.length > 0) throw error(`missing END for <${stack[stack.length - 1].tag}>`, end);
	if (root === undefined) throw error("no root element", end);
	return root;
}

// ── Tree helpers ───────────────────────────────────────────────────

/**
 * Build a node. content: string -> text, Uint8Array -> opaque, array ->
 * children (null/undefined/false entries dropped), omitted -> empty element.
 * Numbers and booleans are not accepted; callers pass strings.
 */
export function el(tag: string, content?: string | Uint8Array | Array<EasNode | null | undefined | false>): EasNode {
	if (content === undefined) return { tag };
	if (typeof content === "string") return { tag, text: content };
	if (content instanceof Uint8Array) return { tag, opaque: content };
	if (Array.isArray(content)) return { tag, children: content.filter((item): item is EasNode => Boolean(item)) };
	throw new WbxmlError(`el("${tag}"): content must be a string, a Uint8Array or an array of nodes, got ${typeof content}`);
}

/** First direct child with this tag, or undefined. */
export function child(node: EasNode | undefined, tag: string): EasNode | undefined {
	return node?.children?.find((item) => item.tag === tag);
}

/** All direct children with this tag. */
export function childrenOf(node: EasNode | undefined, tag: string): EasNode[] {
	return node?.children?.filter((item) => item.tag === tag) ?? [];
}

/** Text of a node: `text`, else `opaque` decoded as UTF-8 (non-fatal), else "". */
export function textOf(node: EasNode | undefined): string {
	if (node === undefined) return "";
	if (node.text !== undefined) return node.text;
	if (node.opaque !== undefined) return textDecoder.decode(node.opaque);
	return "";
}

/** textOf(child(node, tag)), or undefined when the child is absent. */
export function childText(node: EasNode | undefined, tag: string): string | undefined {
	const found = child(node, tag);
	return found === undefined ? undefined : textOf(found);
}

/** True when a direct child with this tag exists (EAS uses empty elements as flags). */
export function has(node: EasNode | undefined, tag: string): boolean {
	return child(node, tag) !== undefined;
}

const escapeXml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Debug rendering as indented XML-like text, opaque shown as
 * `[opaque N bytes]`. For logs and test failure messages only.
 */
export function toDebugXml(node: EasNode): string {
	const lines: string[] = [];
	const walk = (item: EasNode, indent: string): void => {
		if (item.children !== undefined && item.children.length > 0) {
			lines.push(`${indent}<${item.tag}>`);
			for (const inner of item.children) walk(inner, `${indent}  `);
			lines.push(`${indent}</${item.tag}>`);
		} else if (item.opaque !== undefined) {
			lines.push(`${indent}<${item.tag}>[opaque ${item.opaque.length} bytes]</${item.tag}>`);
		} else if (item.text !== undefined && item.text !== "") {
			lines.push(`${indent}<${item.tag}>${escapeXml(item.text)}</${item.tag}>`);
		} else {
			lines.push(`${indent}<${item.tag}/>`);
		}
	};
	walk(node, "");
	return lines.join("\n");
}
