CREATE TABLE [reports].[Line]
(
[RunId] [int] NOT NULL CONSTRAINT [FK_Line_Run] FOREIGN KEY REFERENCES [reports].[Run] ([RunId]) ON DELETE CASCADE,
[Number] [int] NOT NULL,
[Text] [nvarchar] (max) NULL,
CONSTRAINT [PK_Line] PRIMARY KEY ([RunId], [Number])
)
GO
