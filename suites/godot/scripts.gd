extends Node
## The Godot suite's script check (check.mjs): run as a scene, so the project's autoloads and
## global classes exist, it loads every GDScript in the project and quits with 1 if one fails
## to load. A parse error also prints as a SCRIPT ERROR line, which fails the check.


func _ready() -> void:
	var failed := 0
	for path in _scripts("res://"):
		var script := load(path) as Script
		print("%s  %s" % ["ok  " if script != null else "FAIL", path])
		if script == null:
			failed += 1
	get_tree().quit(1 if failed else 0)


## Every .gd file under dir, skipping hidden folders and those a .gdignore keeps from the editor.
func _scripts(dir: String) -> PackedStringArray:
	var out := PackedStringArray()
	for sub in DirAccess.get_directories_at(dir):
		var path := dir.path_join(sub)
		if not sub.begins_with(".") and not FileAccess.file_exists(path.path_join(".gdignore")):
			out.append_array(_scripts(path))
	for file in DirAccess.get_files_at(dir):
		if file.get_extension() == "gd":
			out.append(dir.path_join(file))
	return out
