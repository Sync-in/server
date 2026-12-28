# File operation permissions

File permissions describe the effect of an operation on its source and destination. They are independent from application permissions such as
WebDAV or desktop synchronization access, which must also be granted when the corresponding transport requires them.

## Permission matrix

| File operation                                      | Required content permission                                      |
|-----------------------------------------------------|------------------------------------------------------------------|
| Create, upload, or copy to an absent destination    | `ADD` on the destination                                         |
| Edit an existing regular file                       | `MODIFY` on the destination                                      |
| Delete a resource                                   | `DELETE` on the resource                                         |
| Copy a regular file over an existing regular file   | `MODIFY` on the destination                                      |
| Copy with a structural replacement                  | `ADD` and `DELETE` on the destination                            |
| Move or rename to an absent destination             | `DELETE` on the source and `ADD` on the destination              |
| Move while replacing an existing destination        | `DELETE` on the source, plus `ADD` and `DELETE` on the destination |
| Sync `make` on an absent path                       | `ADD` on the destination                                         |
| Sync `make` on an existing regular file             | `MODIFY` on the destination                                      |
| Lock an existing resource                           | `MODIFY` on the resource                                         |
| Create and lock an unmapped WebDAV resource         | `ADD` and `MODIFY` on the destination                            |

A structural replacement is any overwrite that cannot update one regular file in place, including a file replacing a directory or a directory
replacing an existing resource. The replaced destination follows the normal deletion policy: managed storage can route it through trash, while an
external path without managed trash removes it permanently.

When a move within managed storage replaces an existing file, shares and anchors on the replaced file follow it to trash. Access to the incoming file
follows its own identity and permissions. An in-place overwrite keeps the destination file's identity.

The specialized upload routes have their own create and overwrite contract, documented in
[`operations/files-uploads.md`](operations/files-uploads.md). Do not infer their method-level permission solely from this general matrix.

Permission checks must complete before quota errors, destination precondition errors, parent-directory creation, or any other filesystem mutation.
When Sync is allowed to create missing parent directories, the same destination `ADD` permission authorizes that recursive creation.
